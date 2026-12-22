import { isDeepStrictEqual } from 'node:util';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import { deployReplaceCommand } from '../../../utils/pasteable-command.js';
import {
  DescribeInstancesCommand,
  ModifyInstanceAttributeCommand,
  ModifyInstancePlacementCommand,
  ModifyPrivateDnsNameOptionsCommand,
  type PrivateDnsNameOptionsRequest,
  StopInstancesCommand,
  StartInstancesCommand,
} from '@aws-sdk/client-ec2';
import {
  continueAfterDeadline,
  enclosingDeadlineRemainingMs,
  finishSwap,
  runSwap,
  sleepWithinDeadline,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import type { UpdateContext } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  abortableSleep,
  deferReadiness,
  throwIfReadinessAborted,
} from '../../deferred-readiness.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { isInterruptedWaitError, startInterruptWatch } from '../../interrupt-watch.js';
import { markRefusedBeforeApplying } from '../../../deployment/prior-attempt-scope.js';
import {
  INSTANCE_STATE_POLL_MS,
  INSTANCE_STATE_WAIT_CAP_MS,
  type InstanceMemberPlan,
  STOPPABLE_INSTANCE_STATES,
  STOPPED_AFTER_START_READS,
  instanceStopMembers,
  instanceStoppedAfterStart,
  instancesLeftStoppedByCdkd,
  privateDnsNameOptionsRefusal,
  privateDnsNameOptionsRequest,
  refusedBeforeApplying,
} from './instance-support.js';
import type { EC2Provider } from '../ec2-provider.js';
import { revalidateArming } from './instance-volume-identity.js';
import { armingWithheldReason } from './instance-delete-on-termination.js';
import type { MaskerFn } from '../../masked-retry-logger.js';

export function planPrivateDnsNameOptions(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined,
  plan: InstanceMemberPlan,
  changed: (key: string, same: (a: unknown, b: unknown) => boolean) => boolean,
  standInSkips: (key: string) => boolean
): void {
  const KEY = 'PrivateDnsNameOptions';
  const readable = (v: unknown): PrivateDnsNameOptionsRequest =>
    v != null && privateDnsNameOptionsRefusal(v, resourceType) === undefined
      ? (privateDnsNameOptionsRequest(v) ?? {})
      : {};
  const sameOptions = (a: unknown, b: unknown): boolean =>
    a != null &&
    b != null &&
    privateDnsNameOptionsRefusal(a, resourceType) === undefined &&
    privateDnsNameOptionsRefusal(b, resourceType) === undefined &&
    isDeepStrictEqual(readable(a), readable(b));
  if (!changed(KEY, sameOptions)) return;
  const replaying = context?.replayingState === true;
  const after = properties[KEY];
  if (after === undefined || after === null) {
    if (replaying) {
      this.logger.warn(
        safeMsg`${logicalId} (${resourceType}): the state being restored does not declare PrivateDnsNameOptions, which needs a new instance; the rollback leaves the instance's hostname options as they are.`
      );
      return;
    }
    throw refusedBeforeApplying(
      new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `replace the instance (${deployReplaceCommand()}). CloudFormation creates a new instance when PrivateDnsNameOptions is removed`
      )
    );
  }
  if (standInSkips(KEY)) return;
  const refusal = privateDnsNameOptionsRefusal(after, resourceType);
  if (refusal !== undefined) {
    if (replaying || context?.desiredFromAwsReadback === true) {
      this.logger.warn(
        safeMsg`${logicalId} (${resourceType}): ${refusal}; the hostname options are left at their current AWS value.`
      );
      return;
    }
    throw refusedBeforeApplying(
      new ProvisioningError(
        `${refusal}. The instance ${logicalId} was not updated.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  const want = readable(after);
  const had = readable(previousProperties[KEY]);
  const request: NonNullable<InstanceMemberPlan['privateDnsNameOptions']> = {};
  if (want.HostnameType !== undefined && want.HostnameType !== had.HostnameType) {
    request.PrivateDnsHostnameType = want.HostnameType;
  }
  for (const member of [
    'EnableResourceNameDnsARecord',
    'EnableResourceNameDnsAAAARecord',
  ] as const) {
    if (want[member] !== undefined && want[member] !== had[member]) {
      request[member] = want[member];
    }
  }
  // A `drift --revert` previous side is the readback, which reports every member, so an omitted
  // member there is no removal.
  const removedMembers =
    context?.desiredFromAwsReadback === true
      ? []
      : (Object.keys(had) as Array<keyof PrivateDnsNameOptionsRequest>).filter(
          (m) => want[m] === undefined
        );
  for (const member of [
    'EnableResourceNameDnsARecord',
    'EnableResourceNameDnsAAAARecord',
  ] as const) {
    if (removedMembers.includes(member) && had[member] !== false) request[member] = false;
  }
  if (removedMembers.includes('HostnameType') && had.HostnameType !== 'ip-name') {
    // cfn-verdict: ec2-instance-private-dns-removal (dated in scripts/cfn-verdicts.ts, #8006)
    if (!replaying) {
      throw refusedBeforeApplying(
        new ProvisioningError(
          safeMsg`${logicalId} (${resourceType}): PrivateDnsNameOptions HostnameType was removed from the template, and resetting it to ip-name needs the instance stopped. Keep it declared (set ip-name to change it with a stop and a start), or remove the whole PrivateDnsNameOptions block, which replaces the instance. The instance was not updated.`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
    this.logger.warn(
      safeMsg`${logicalId} (${resourceType}): the state being restored does not declare PrivateDnsNameOptions HostnameType; the rollback leaves it at its current AWS value.`
    );
  }
  if (Object.keys(request).length > 0) plan.privateDnsNameOptions = request;
}

/** Must run before any mutating call of the update. */
export async function prepareInstanceMemberUpdates(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  plan: InstanceMemberPlan
): Promise<void> {
  const needsDefaultGroup = plan.securityGroups?.kind === 'vpc-default';
  const tenancy = plan.tenancyAddition;
  if (instanceStopMembers(plan).length === 0 && !needsDefaultGroup && tenancy === undefined) {
    return;
  }
  const resp = await this.ec2Client.send(
    new DescribeInstancesCommand({ InstanceIds: [physicalId] })
  );
  const instance = resp.Reservations?.[0]?.Instances?.[0];
  // EC2 takes a `HostnameType` only on a stopped instance, even an unchanged one, so never send
  // the current value.
  const dns = plan.privateDnsNameOptions;
  if (
    dns?.PrivateDnsHostnameType !== undefined &&
    instance?.PrivateDnsNameOptions?.HostnameType === dns.PrivateDnsHostnameType
  ) {
    const { PrivateDnsHostnameType: _sameAsLive, ...rest } = dns;
    if (Object.keys(rest).length > 0) plan.privateDnsNameOptions = rest;
    else delete plan.privateDnsNameOptions;
  }
  const placement = plan.placement;
  if (placement !== undefined) {
    // An instance off a Dedicated Host may report no `Affinity`; EC2's default is `default`.
    const liveAffinity = instance?.Placement?.Affinity ?? 'default';
    if (placement.Affinity !== undefined && liveAffinity === placement.Affinity) {
      delete placement.Affinity;
    }
    if (placement.HostId !== undefined && instance?.Placement?.HostId === placement.HostId) {
      delete placement.HostId;
    }
    if (placement.Affinity === undefined && placement.HostId === undefined) delete plan.placement;
  }
  if (plan.kernelId !== undefined && instance?.KernelId === plan.kernelId) delete plan.kernelId;
  if (plan.ramdiskId !== undefined && instance?.RamdiskId === plan.ramdiskId) delete plan.ramdiskId;
  if (plan.ebsOptimized !== undefined && instance?.EbsOptimized === plan.ebsOptimized) {
    delete plan.ebsOptimized;
  }
  const stopMembers = instanceStopMembers(plan);
  const needsStop = stopMembers.length > 0;
  if (tenancy !== undefined) {
    const live = instance?.Placement?.Tenancy;
    if (live !== tenancy.value) {
      if (tenancy.replaying) {
        this.logger.warn(
          safeMsg`${logicalId} (${resourceType}): the state being restored declares Tenancy ${tenancy.value}, but the instance has ${live ?? 'an unreadable tenancy'}; the rollback leaves it as it is.`
        );
      } else {
        throw markRefusedBeforeApplying(
          new ResourceUpdateNotSupportedError(
            resourceType,
            logicalId,
            safeMsg`the template declares Tenancy ${tenancy.value}, the instance has ${live ?? 'a tenancy DescribeInstances did not report'}, and the state record does not say which tenancy it was launched with. Changing it needs a new instance: replace it with ${deployReplaceCommand()}, or declare Tenancy ${live ?? 'as the instance has it'}`
          )
        );
      }
    }
  }
  if (needsStop) {
    const members = stopMembers.join(' and ');
    if (instance?.RootDeviceType === 'instance-store') {
      throw markRefusedBeforeApplying(
        new ResourceUpdateNotSupportedError(
          resourceType,
          logicalId,
          `${members} can change only on a stopped instance, and an instance-store-backed instance cannot be stopped; ${plan.instanceType !== undefined || plan.userData !== undefined ? 'CloudFormation replaces it' : 'it needs a new instance'}. Re-deploy with ${deployReplaceCommand()}.`
        )
      );
    }
    const state = instance?.State?.Name;
    if (!STOPPABLE_INSTANCE_STATES.has(state ?? '')) {
      throw refusedBeforeApplying(
        new ProvisioningError(
          `${logicalId} (${resourceType}): instance ${physicalId} is ${state ?? 'not returned by DescribeInstances'}, so its ${members} cannot be changed. The instance was not updated.`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
  }
  if (needsDefaultGroup) {
    plan.securityGroups = {
      kind: 'set',
      ids: [
        await this.vpcDefaultSecurityGroupId(logicalId, physicalId, resourceType, instance?.VpcId),
      ],
    };
  }
}

export async function applyInstanceMemberUpdates(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  plan: InstanceMemberPlan,
  maskSecrets?: MaskerFn
): Promise<void> {
  const applied: string[] = [];
  if (plan.securityGroups?.kind === 'set') {
    await this.ec2Client.send(
      new ModifyInstanceAttributeCommand({
        InstanceId: physicalId,
        Groups: plan.securityGroups.ids,
      })
    );
    applied.push('the new SecurityGroupIds');
  }

  if (plan.profile !== undefined) {
    await this.applyInstanceProfileChange(logicalId, physicalId, plan.profile, maskSecrets);
    applied.push(
      plan.profile.kind === 'remove'
        ? 'the IamInstanceProfile removed'
        : 'the new IamInstanceProfile'
    );
  }

  const deleteOnTermination = await revalidatedDeleteOnTermination.call(
    this,
    logicalId,
    resourceType,
    physicalId,
    plan
  );
  if (deleteOnTermination.length > 0) {
    await this.ec2Client.send(
      new ModifyInstanceAttributeCommand({
        InstanceId: physicalId,
        BlockDeviceMappings: deleteOnTermination.map((f) => ({
          DeviceName: f.DeviceName,
          Ebs: { DeleteOnTermination: f.DeleteOnTermination },
        })),
      })
    );
    applied.push('the new DeleteOnTermination');
  }

  if (plan.shutdownBehavior !== undefined) {
    await this.ec2Client.send(
      new ModifyInstanceAttributeCommand({
        InstanceId: physicalId,
        InstanceInitiatedShutdownBehavior: { Value: plan.shutdownBehavior },
      })
    );
    applied.push('the new InstanceInitiatedShutdownBehavior');
  }

  if (plan.sourceDestCheck !== undefined) {
    await this.ec2Client.send(
      new ModifyInstanceAttributeCommand({
        InstanceId: physicalId,
        SourceDestCheck: { Value: plan.sourceDestCheck },
      })
    );
    applied.push('the new SourceDestCheck');
  }

  const dns = plan.privateDnsNameOptions;
  if (dns !== undefined && dns.PrivateDnsHostnameType === undefined) {
    await this.ec2Client.send(
      new ModifyPrivateDnsNameOptionsCommand({ InstanceId: physicalId, ...dns })
    );
    applied.push('the new PrivateDnsNameOptions');
  }

  // Detach first, so a `Device` change can re-attach the same volume.
  if (plan.volumes !== undefined) {
    for (const volume of plan.volumes.detach) {
      throwIfDeadlineExpired(); // go-to-k/cdkd#8837
      await this.detachInstanceVolume(logicalId, physicalId, resourceType, volume);
      applied.push(`volume ${volume.VolumeId} detached from ${volume.Device}`);
    }
    for (const volume of plan.volumes.attach) {
      throwIfDeadlineExpired(); // go-to-k/cdkd#8837
      await this.attachInstanceVolume(logicalId, physicalId, resourceType, volume);
      applied.push(`volume ${volume.VolumeId} attached at ${volume.Device}`);
    }
  }

  const stopMembers = instanceStopMembers(plan);
  const stopWhat = stopMembers.join(' / ');
  if (stopMembers.length === 0) {
    if (instancesLeftStoppedByCdkd.has(physicalId)) {
      let state = await this.readInstanceState(physicalId);
      if (state === 'stopping') {
        state = await this.waitForInstanceState(logicalId, physicalId, resourceType, 'stopped');
      }
      if (state === 'stopped') {
        await this.ec2Client.send(new StartInstancesCommand({ InstanceIds: [physicalId] }));
      }
      instancesLeftStoppedByCdkd.delete(physicalId);
    }
    return;
  }

  let state = await this.readInstanceState(physicalId);
  if (state === 'pending') {
    state = await this.waitForInstanceState(logicalId, physicalId, resourceType, 'running');
  } else if (state === 'stopping') {
    state = await this.waitForInstanceState(logicalId, physicalId, resourceType, 'stopped');
  }
  if (state !== 'stopped' && state !== 'running') {
    throw markNonRetryable(
      new ProvisioningError(
        `${logicalId} (${resourceType}): instance ${physicalId} became ${state ?? 'not returned by DescribeInstances'} during the update, so its ${stopWhat} were not changed`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  const startAfter = state === 'running' || instancesLeftStoppedByCdkd.has(physicalId);

  // Moved by the swap's halves, so not narrowed here.
  let phase = 'stop' as 'stop' | 'modify' | 'start' | 'wait';
  let stopIssued = false;
  // Set once the swap's recovery ran: the catch below has nothing to add.
  let restartHandled = false;
  const startCommand = `aws ec2 start-instances --instance-ids ${physicalId}`;
  const carriesNow = (): string =>
    applied.length === 0 ? 'its previous settings' : `${applied.join(' and ')} already applied`;
  // go-to-k/cdkd#8837: a stopped instance is down until the start; once the
  // stop went out, the stopped wait, the modifies and the start run as one
  // swap, and a failure (or Ctrl-C) before the start waits the stop out
  // (bounded) and starts the instance again instead.
  const changeWhileStopped = async (): Promise<void> => {
    if (stopIssued) await this.waitForInstanceState(logicalId, physicalId, resourceType, 'stopped');
    phase = 'modify';
    // Turn EBS optimization off before a type change and on after it, so no type meets a value it
    // cannot hold.
    if (plan.ebsOptimized === false) {
      await this.ec2Client.send(
        new ModifyInstanceAttributeCommand({
          InstanceId: physicalId,
          EbsOptimized: { Value: plan.ebsOptimized },
        })
      );
      applied.push('the new EbsOptimized');
    }
    if (plan.instanceType !== undefined) {
      await this.ec2Client.send(
        new ModifyInstanceAttributeCommand({
          InstanceId: physicalId,
          InstanceType: { Value: plan.instanceType },
        })
      );
      applied.push('the new InstanceType');
    }
    if (plan.userData !== undefined) {
      await this.ec2Client.send(
        new ModifyInstanceAttributeCommand({
          InstanceId: physicalId,
          UserData: { Value: plan.userData },
        })
      );
      applied.push('the new UserData');
    }
    if (dns?.PrivateDnsHostnameType !== undefined) {
      await this.ec2Client.send(
        new ModifyPrivateDnsNameOptionsCommand({ InstanceId: physicalId, ...dns })
      );
      applied.push('the new PrivateDnsNameOptions');
    }
    if (plan.placement !== undefined) {
      await this.ec2Client.send(
        new ModifyInstancePlacementCommand({ InstanceId: physicalId, ...plan.placement })
      );
      applied.push(`the new ${Object.keys(plan.placement).join(' and ')}`);
    }
    if (plan.kernelId !== undefined) {
      await this.ec2Client.send(
        new ModifyInstanceAttributeCommand({
          InstanceId: physicalId,
          Kernel: { Value: plan.kernelId },
        })
      );
      applied.push('the new KernelId');
    }
    if (plan.ramdiskId !== undefined) {
      await this.ec2Client.send(
        new ModifyInstanceAttributeCommand({
          InstanceId: physicalId,
          Ramdisk: { Value: plan.ramdiskId },
        })
      );
      applied.push('the new RamdiskId');
    }
    if (plan.ebsOptimized === true) {
      await this.ec2Client.send(
        new ModifyInstanceAttributeCommand({
          InstanceId: physicalId,
          EbsOptimized: { Value: plan.ebsOptimized },
        })
      );
      applied.push('the new EbsOptimized');
    }
    if (!startAfter) return;
    phase = 'start';
    await this.ec2Client.send(new StartInstancesCommand({ InstanceIds: [physicalId] }));
    instancesLeftStoppedByCdkd.delete(physicalId);
  };
  try {
    await runSwap({
      what: `EC2 Instance ${logicalId} ${stopWhat} change`,
      callerFinishes: true,
      first: async (accepted) => {
        if (state !== 'running') return;
        this.logger.info(
          safeMsg`Stopping EC2 Instance ${logicalId} (${physicalId}) to change its ${stopMembers.join(' and ')}; it is started again afterwards`
        );
        await this.ec2Client.send(new StopInstancesCommand({ InstanceIds: [physicalId] }));
        stopIssued = true;
        accepted();
      },
      second: changeWhileStopped,
      recover: async () => {
        if (phase === 'start' || !startAfter) return;
        restartHandled = true;
        const carries = carriesNow();
        try {
          // Past the stop wait (`modify`), it is stopped: no second wait.
          if (phase === 'stop' && stopIssued) {
            await this.waitForInstanceState(logicalId, physicalId, resourceType, 'stopped');
          }
          await this.ec2Client.send(new StartInstancesCommand({ InstanceIds: [physicalId] }));
          instancesLeftStoppedByCdkd.delete(physicalId);
          this.logger.warn(
            safeMsg`${logicalId}: the ${stopWhat} change failed after instance ${physicalId} was stopped; cdkd started it again, with ${carries}.`
          );
        } catch (startFailure) {
          instancesLeftStoppedByCdkd.add(physicalId);
          this.logger.warn(
            safeMsg`${logicalId}: instance ${physicalId} was stopped for a ${stopWhat} change that failed, and starting it again failed too (${describeAwsFailure(startFailure).summary}); it is stopped, with ${carries}. Start it with: ${startCommand}`
          );
        }
      },
    });
    // The swap is whole; the wait below confirms its start.
    if (phase === 'start') phase = 'wait';
    finishSwap(`EC2 Instance ${logicalId} ${stopWhat} change`);
    if (!startAfter) return;
    if (process.env['CDKD_NO_WAIT'] === 'true') {
      this.logger.debug(
        safeMsg`Instance ${physicalId} started (skipping running-state wait per --no-wait)`
      );
      deferReadiness(logicalId, resourceType, physicalId, (signal) =>
        this.waitForInstanceState(logicalId, physicalId, resourceType, 'running', {
          stoppedIsTerminal: true,
          signal,
        })
      );
      return;
    }
    phase = 'wait';
    await this.waitForInstanceState(logicalId, physicalId, resourceType, 'running', {
      stoppedIsTerminal: true,
    });
  } catch (error) {
    if (restartHandled) throw error;
    const carries = carriesNow();
    if (phase === 'stop' && !stopIssued) throw error;
    if (phase === 'wait') {
      if (instanceStoppedAfterStart.has(error as object)) {
        instancesLeftStoppedByCdkd.add(physicalId);
        this.logger.warn(
          safeMsg`${logicalId}: instance ${physicalId} stopped again right after cdkd started it, with ${carries}. Start it with: ${startCommand}`
        );
      }
      throw error;
    }
    if (!stopIssued && !startAfter) throw error;
    // An instance cdkd left stopped earlier, whose change failed before any
    // stop of this call: start it again (go-to-k/cdkd#8837: past the deadline
    // too); after Ctrl-C the warning below says how.
    const retryStart = phase !== 'start' && !isInterruptedWaitError(error);
    if (retryStart) {
      let startFailure: unknown;
      try {
        await continueAfterDeadline(() =>
          this.ec2Client.send(new StartInstancesCommand({ InstanceIds: [physicalId] }))
        );
      } catch (e) {
        startFailure = e ?? new Error('StartInstances failed');
      }
      if (startFailure === undefined) {
        instancesLeftStoppedByCdkd.delete(physicalId);
        this.logger.warn(
          safeMsg`${logicalId}: the ${stopWhat} change failed after instance ${physicalId} was stopped; cdkd started it again, with ${carries}.`
        );
      } else {
        instancesLeftStoppedByCdkd.add(physicalId);
        this.logger.warn(
          safeMsg`${logicalId}: instance ${physicalId} was stopped for a ${stopWhat} change that failed, and starting it again failed too (${describeAwsFailure(startFailure).summary}); it is stopped, with ${carries}. Start it with: ${startCommand}`
        );
      }
      throw error;
    }
    instancesLeftStoppedByCdkd.add(physicalId);
    this.logger.warn(
      phase === 'stop'
        ? safeMsg`${logicalId}: instance ${physicalId} was being stopped for a ${stopWhat} change that did not finish. Once it is stopped, start it with: ${startCommand}`
        : safeMsg`${logicalId}: instance ${physicalId} is stopped, with ${carries}; cdkd did not start it again. Start it with: ${startCommand}`
    );
    throw error;
  }
}

export async function readInstanceState(
  this: EC2Provider,
  physicalId: string
): Promise<string | undefined> {
  const resp = await this.ec2Client.send(
    new DescribeInstancesCommand({ InstanceIds: [physicalId] })
  );
  return resp.Reservations?.[0]?.Instances?.[0]?.State?.Name;
}

export async function waitForInstanceState(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  target: 'running' | 'stopped',
  opts: { stoppedIsTerminal?: boolean; signal?: AbortSignal } = {}
): Promise<string> {
  const watch = startInterruptWatch(`EC2 Instance ${logicalId} ${target} wait`);
  const capAt = Date.now() + sdkWaitCapMs('AWS::EC2::Instance', INSTANCE_STATE_WAIT_CAP_MS);
  let last: string | undefined;
  let stoppedReads = 0;
  try {
    for (;;) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      throwIfReadinessAborted(opts.signal);
      const remaining = Math.min(enclosingDeadlineRemainingMs(), capAt - Date.now());
      if (remaining <= 0) {
        throw markNonRetryable(
          new ProvisioningError(
            `${logicalId} (${resourceType}): timed out waiting for instance ${physicalId} to be ${target} (last state: ${last ?? 'none reported'})`,
            resourceType,
            logicalId,
            physicalId
          )
        );
      }
      const previous = last;
      last = await this.readInstanceState(physicalId);
      if (last === target) return last;
      stoppedReads = last === 'stopped' ? stoppedReads + 1 : 0;
      // After a start, `pending` back to `stopped` (or a persisting `stopped`) means AWS undid the
      // start.
      if (
        opts.stoppedIsTerminal === true &&
        last === 'stopped' &&
        (previous === 'pending' || stoppedReads >= STOPPED_AFTER_START_READS)
      ) {
        const stopped = markNonRetryable(
          new ProvisioningError(
            `${logicalId} (${resourceType}): instance ${physicalId} stopped again right after it was started; run \`aws ec2 describe-instances --instance-ids ${physicalId}\` and read StateReason for AWS's cause`,
            resourceType,
            logicalId,
            physicalId
          )
        );
        instanceStoppedAfterStart.add(stopped);
        throw stopped;
      }
      if (last === 'terminated' || last === 'shutting-down' || last === undefined) {
        throw markNonRetryable(
          new ProvisioningError(
            `${logicalId} (${resourceType}): instance ${physicalId} is ${last ?? 'no longer returned by DescribeInstances'} while cdkd waited for it to be ${target}`,
            resourceType,
            logicalId,
            physicalId
          )
        );
      }
      if (watch.isInterrupted()) throw watch.onInterrupted();
      // The poll below ends at the deadline itself (go-to-k/cdkd#8837).
      await abortableSleep(
        async (ms) => {
          await sleepWithinDeadline(ms, (t) => this.sleep(t));
        },
        Math.max(0, Math.min(INSTANCE_STATE_POLL_MS, enclosingDeadlineRemainingMs())),
        opts.signal
      );
    }
  } finally {
    watch.dispose();
  }
}

/** `revalidateArming` must be read immediately before the write, on every attempt. */
async function revalidatedDeleteOnTermination(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  plan: InstanceMemberPlan
): Promise<Array<{ DeviceName: string; DeleteOnTermination: boolean }>> {
  const flips = plan.deleteOnTermination ?? [];
  const proof = plan.deleteOnTerminationProof;
  if (proof === undefined || !flips.some((f) => f.DeleteOnTermination)) return flips;
  const armed = proof.volumes.filter((v) =>
    flips.some((f) => f.DeleteOnTermination && f.DeviceName === v.DeviceName)
  );
  const { confirmed, reasons } = await revalidateArming(
    this.ec2Client,
    physicalId,
    armed,
    proof.imageId
  );
  const dropped = flips.filter((f) => f.DeleteOnTermination && !confirmed.has(f.DeviceName));
  if (dropped.length === 0) return flips;
  const withheld = armingWithheldReason(
    dropped.map((f) => f.DeviceName),
    safeMsg`the instance changed after the drift read (${reasons.join('; ')})`
  );
  this.logger.warn(safeMsg`${logicalId} (${resourceType}): ${withheld}`);
  plan.deleteOnTerminationWithheld = withheld;
  return flips.filter((f) => !dropped.includes(f));
}

export const instanceApplyMethods = {
  planPrivateDnsNameOptions,
  prepareInstanceMemberUpdates,
  applyInstanceMemberUpdates,
  readInstanceState,
  waitForInstanceState,
};
