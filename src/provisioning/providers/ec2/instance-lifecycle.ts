import {
  DescribeSecurityGroupsCommand,
  TerminateInstancesCommand,
  DescribeInstancesCommand,
  AssociateIamInstanceProfileCommand,
  DescribeIamInstanceProfileAssociationsCommand,
  waitUntilInstanceTerminated,
  DescribeVolumesCommand,
  type InstanceMetadataOptionsRequest,
  AttachVolumeCommand,
  DetachVolumeCommand,
  ReplaceIamInstanceProfileAssociationCommand,
  DisassociateIamInstanceProfileCommand,
} from '@aws-sdk/client-ec2';
import { markDeleteAccepted } from '../../delete-started.js';
import { sdkWaitCapMs, sdkWaiterSeconds } from '../../resource-timeout-registry.js';
import {
  deadlineWaiterConfig,
  enclosingDeadlineRemainingMs,
  rethrowIfDeadlineStopped,
  sleepWithinDeadline,
  throwIfDeadlineExpired,
  deadlineRetrySleep,
} from '../../../deployment/resource-deadline.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import {
  ec2InstanceProtectionSite,
  isTerminationProtectionPropagationError,
  observeThenDisableInstanceApiTermination,
  reDisableInstanceApiTermination,
  reEnableInstanceApiTermination,
  TERMINATION_PROTECTION_MAX_ATTEMPTS,
} from '../../ec2-termination-protection.js';
import {
  deleteWithProtectionCompensation,
  protectionFlipKey,
  type ProtectionFlipRecord,
} from '../deletion-protection-compensation.js';
import {
  createMaskedLogSinks,
  maskerOrIdentity,
  type MaskerFn,
} from '../../masked-retry-logger.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { INSTANCE_NOT_FOUND_NAMES, isNamedError } from './common.js';
import {
  INSTANCE_STATE_POLL_MS,
  INSTANCE_STATE_WAIT_CAP_MS,
  type InstanceMemberPlan,
  type InstanceVolume,
  PROFILE_DISASSOCIATING_DELAY_MS,
  PROFILE_DISASSOCIATING_POLLS,
  VOLUME_ATTACHMENT_NONE_READS,
  VOLUME_ATTACHMENT_POLL_MS,
  VOLUME_ATTACHMENT_WAIT_CAP_MS,
  VOLUME_NOT_FOUND_NAMES,
  describedInstanceAttributes,
  instanceSsmAssociationEntries,
  instanceSsmAssociationsRefusal,
  refusedBeforeApplying,
  staleSsmAssociationRemedy,
} from './instance-support.js';
import { waitForInstanceProfileAssociationSettled } from './instance-settle-wait.js';
import { isGoneAnswer } from './gone-answer.js';
import { acceptingOwnReplay } from '../ambiguous-create.js';
import type { EC2Provider } from '../ec2-provider.js';
import { waitReads } from '../../status-read-again.js';

export async function readVolumeAttachment(
  this: EC2Provider,
  instanceId: string,
  volume: InstanceVolume,
  anyDevice = false
): Promise<string> {
  let resp;
  try {
    resp = await this.ec2Client.send(new DescribeVolumesCommand({ VolumeIds: [volume.VolumeId] }));
  } catch (error) {
    if (isNamedError(error, VOLUME_NOT_FOUND_NAMES)) return 'gone';
    throw error;
  }
  const found = resp.Volumes?.find((v) => v.VolumeId === volume.VolumeId);
  if (found === undefined) return 'gone';
  const attachment = (found.Attachments ?? []).find(
    (a) => a.InstanceId === instanceId && (anyDevice || a.Device === volume.Device)
  );
  return attachment?.State ?? 'none';
}

export async function attachInstanceVolume(
  this: EC2Provider,
  logicalId: string,
  instanceId: string,
  resourceType: string,
  volume: InstanceVolume,
  onAccepted?: () => void
): Promise<void> {
  try {
    await this.ec2Client.send(
      new AttachVolumeCommand({
        InstanceId: instanceId,
        VolumeId: volume.VolumeId,
        Device: volume.Device,
      })
    );
  } catch (error) {
    const state = await this.readVolumeAttachment(instanceId, volume).catch(() => 'none');
    if (state !== 'attaching' && state !== 'attached') {
      // AttachVolume has no client token: after a retry, timeout or 5xx it may have attached; only
      // a first-attempt 4xx has not.
      const meta = (
        error as { $metadata?: { httpStatusCode?: unknown; attempts?: unknown } } | null
      )?.$metadata;
      const status = meta?.httpStatusCode;
      const retried = typeof meta?.attempts === 'number' && meta.attempts > 1;
      if (retried || !(typeof status === 'number' && status >= 400 && status < 500)) {
        onAccepted?.();
      }
      throw error;
    }
  }
  onAccepted?.();
  await this.waitForVolumeAttachment(logicalId, instanceId, resourceType, volume, 'attached');
}

export async function detachInstanceVolume(
  this: EC2Provider,
  logicalId: string,
  instanceId: string,
  resourceType: string,
  volume: InstanceVolume
): Promise<void> {
  try {
    // No Device: a stale recorded Device must still detach the volume.
    await this.ec2Client.send(
      new DetachVolumeCommand({ InstanceId: instanceId, VolumeId: volume.VolumeId })
    );
  } catch (error) {
    const state = await this.readVolumeAttachment(instanceId, volume, true).catch(() => 'attached');
    if (state !== 'none' && state !== 'gone' && state !== 'detaching') throw error;
  }
  await this.waitForVolumeAttachment(logicalId, instanceId, resourceType, volume, 'detached');
}

export async function waitForVolumeAttachment(
  this: EC2Provider,
  logicalId: string,
  instanceId: string,
  resourceType: string,
  volume: InstanceVolume,
  target: 'attached' | 'detached'
): Promise<void> {
  const watch = startInterruptWatch(`EC2 Instance ${logicalId} volume ${target} wait`);
  const capAt = Date.now() + VOLUME_ATTACHMENT_WAIT_CAP_MS;
  let last: string | undefined;
  let noneReads = 0;
  const reads = waitReads(this.logger, `EC2 Instance ${logicalId} volume`, 'ends-on-interrupt');
  const pause = async (): Promise<void> => {
    await sleepWithinDeadline(
      Math.max(0, Math.min(VOLUME_ATTACHMENT_POLL_MS, enclosingDeadlineRemainingMs())),
      (ms) => this.sleep(ms)
    );
  };
  try {
    for (;;) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      const remaining = Math.min(enclosingDeadlineRemainingMs(), capAt - Date.now());
      if (remaining <= 0) {
        throw markNonRetryable(
          new ProvisioningError(
            `${logicalId} (${resourceType}): timed out waiting for volume ${volume.VolumeId} to be ${target} at ${volume.Device} on instance ${instanceId} (last attachment state: ${last ?? 'none reported'})${reads.note()}`,
            resourceType,
            logicalId,
            instanceId
          )
        );
      }
      const state = await reads.next(() =>
        this.readVolumeAttachment(instanceId, volume, target === 'detached')
      );
      if (state === undefined) {
        if (watch.isInterrupted()) throw watch.onInterrupted();
        await pause();
        continue;
      }
      last = state;
      if (target === 'attached' && last === 'attached') return;
      if (target === 'detached' && (last === 'none' || last === 'gone')) return;
      // A read right after AttachVolume can lag, so only a persisting `none` means the attach
      // failed.
      noneReads = last === 'none' ? noneReads + 1 : 0;
      if (target === 'attached' && (last === 'gone' || noneReads >= VOLUME_ATTACHMENT_NONE_READS)) {
        throw markNonRetryable(
          new ProvisioningError(
            `${logicalId} (${resourceType}): volume ${volume.VolumeId} is ${last === 'gone' ? 'no longer returned by DescribeVolumes' : `not attached at ${volume.Device}`} while cdkd waited for it to attach to instance ${instanceId}`,
            resourceType,
            logicalId,
            instanceId
          )
        );
      }
      if (watch.isInterrupted()) throw watch.onInterrupted();
      await pause();
    }
  } finally {
    watch.dispose();
  }
}

/** Must never throw: create cleanup re-throws the create's own error. */
export async function waitForFailedLaunchTerminated(
  this: EC2Provider,
  logicalId: string,
  instanceId: string
): Promise<string> {
  const watch = startInterruptWatch(`EC2 Instance ${logicalId} termination wait`);
  const capAt = Date.now() + sdkWaitCapMs('AWS::EC2::Instance', INSTANCE_STATE_WAIT_CAP_MS);
  try {
    for (;;) {
      if (watch.isInterrupted()) return 'interrupted';
      if (Math.min(enclosingDeadlineRemainingMs(), capAt - Date.now()) <= 0) {
        return 'timed out';
      }
      let state: string | undefined;
      try {
        state = await this.readInstanceState(instanceId);
      } catch (error) {
        if (isNamedError(error, INSTANCE_NOT_FOUND_NAMES)) return 'terminated';
        return `read failed: ${describeAwsFailure(error).detail}`;
      }
      if (state === 'terminated' || state === undefined) return 'terminated';
      if (watch.isInterrupted()) return 'interrupted';
      await sleepWithinDeadline(
        Math.max(0, Math.min(INSTANCE_STATE_POLL_MS, enclosingDeadlineRemainingMs())),
        (ms) => this.sleep(ms)
      );
    }
  } finally {
    watch.dispose();
  }
}

export async function vpcDefaultSecurityGroupId(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  vpcId: string | undefined
): Promise<string> {
  const groups =
    vpcId === undefined
      ? undefined
      : await this.ec2Client.send(
          new DescribeSecurityGroupsCommand({
            Filters: [
              { Name: 'vpc-id', Values: [vpcId] },
              { Name: 'group-name', Values: ['default'] },
            ],
          })
        );
  const id = groups?.SecurityGroups?.[0]?.GroupId;
  if (id === undefined) {
    throw refusedBeforeApplying(
      new ProvisioningError(
        `${logicalId} (${resourceType}): SecurityGroupIds was removed, and the default security group of instance ${physicalId}'s VPC (${vpcId ?? 'unknown'}) could not be found to put in its place. The instance was not updated.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  return id;
}

export async function applyInstanceProfileChange(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  change: NonNullable<InstanceMemberPlan['profile']>,
  maskSecrets?: MaskerFn
): Promise<void> {
  // Associating while the old association is `disassociating` fails with IncorrectState.
  let assoc = await this.ec2Client.send(
    new DescribeIamInstanceProfileAssociationsCommand({
      Filters: [{ Name: 'instance-id', Values: [physicalId] }],
    })
  );
  const reads = waitReads(this.logger, `EC2 Instance ${logicalId} profile`, 'ends-on-interrupt');
  for (
    let poll = 1;
    poll <= PROFILE_DISASSOCIATING_POLLS &&
    (assoc.IamInstanceProfileAssociations ?? []).some((a) => a.State === 'disassociating');
    poll++
  ) {
    await this.sleep(PROFILE_DISASSOCIATING_DELAY_MS);
    assoc =
      (await reads.next(() =>
        this.ec2Client.send(
          new DescribeIamInstanceProfileAssociationsCommand({
            Filters: [{ Name: 'instance-id', Values: [physicalId] }],
          })
        )
      )) ?? assoc;
  }
  const current = assoc.IamInstanceProfileAssociations?.find(
    (a) => a.State === 'associated' || a.State === 'associating'
  );
  const log = createMaskedLogSinks(this.logger, maskSecrets);
  const site = {
    client: this.ec2Client,
    logicalId,
    instanceId: physicalId,
    maskSecrets: log.mask,
    debug: log.debug,
  };
  if (change.kind === 'remove') {
    if (current?.AssociationId === undefined) return;
    await this.ec2Client.send(
      new DisassociateIamInstanceProfileCommand({ AssociationId: current.AssociationId })
    );
    await waitForInstanceProfileAssociationSettled(site, {
      kind: 'disassociated',
      associationId: current.AssociationId,
    });
    return;
  }
  const spec = change.arn !== undefined ? { Arn: change.arn } : { Name: change.name };
  const maxAttempts = 10;
  for (let attempt = 1; ; attempt++) {
    throwIfDeadlineExpired();
    let sent;
    try {
      // After an own replay the wait below finds the association by its profile.
      sent =
        current?.AssociationId !== undefined
          ? await acceptingOwnReplay(
              new ReplaceIamInstanceProfileAssociationCommand({
                AssociationId: current.AssociationId,
                IamInstanceProfile: spec,
              }),
              (command) => this.ec2Client.send(command),
              (error) => error.name === 'InvalidAssociationID.NotFound'
            )
          : await acceptingOwnReplay(
              new AssociateIamInstanceProfileCommand({
                InstanceId: physicalId,
                IamInstanceProfile: spec,
              }),
              (command) => this.ec2Client.send(command),
              (error) => error.name === 'IncorrectState'
            );
    } catch (error) {
      const msg = describeAwsFailure(error).detail;
      if (this.isInstanceProfilePropagationError(msg) && attempt < maxAttempts) {
        this.logger.debug(
          safeMsg`IAM instance profile not yet propagated for ${logicalId} (${physicalId}) (attempt ${attempt}/${maxAttempts}: ${msg}), retrying in ${attempt}s...`
        );
        await deadlineRetrySleep(attempt * 1000, error, (ms) => this.sleep(ms));
        continue;
      }
      throw error;
    }
    await waitForInstanceProfileAssociationSettled(site, {
      kind: 'associated',
      associationId: sent?.IamInstanceProfileAssociation?.AssociationId,
      arn: change.arn,
      name: change.name,
    });
    return;
  }
}

export function shallowEqual(
  this: EC2Provider,
  a: InstanceMetadataOptionsRequest,
  b: InstanceMetadataOptionsRequest | undefined
): boolean {
  if (b === undefined) return false;
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const keysA = Object.keys(ra);
  const keysB = Object.keys(rb);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => ra[k] === rb[k]);
}

export async function deleteInstance(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext,
  properties?: Record<string, unknown>
): Promise<void> {
  const ssm = properties?.['SsmAssociations'];
  const ssmReadable = instanceSsmAssociationsRefusal(ssm, resourceType) === undefined;
  const ssmDocumentNames = ssmReadable
    ? instanceSsmAssociationEntries(ssm).map((e) => e.DocumentName)
    : [];
  if (!ssmReadable) {
    this.logger.warn(
      safeMsg`${logicalId} (${resourceType}): the record's SsmAssociations is unreadable, so cdkd cannot tell which SSM association of ${physicalId} is this resource's and skips the association cleanup. ${staleSsmAssociationRemedy(physicalId, await this.ssmRemedyRegion(context?.expectedRegion), context?.maskSecrets)}.`
    );
  }
  // Printed commands must never fall back to the operator's default region.
  let commandRegion = context?.expectedRegion?.trim() || undefined;
  if (commandRegion === undefined && context?.removeProtection === true) {
    try {
      commandRegion =
        canonicalizeRegion((await this.ec2Client.config.region())?.trim()) || undefined;
    } catch {
      commandRegion = undefined;
    }
  }
  await deleteWithProtectionCompensation({
    registry: this.protectionFlips,
    key: protectionFlipKey(resourceType, physicalId, context?.expectedRegion),
    run: (flip) =>
      this.terminateInstance(logicalId, physicalId, resourceType, context, flip, ssmDocumentNames),
    compensation: {
      logicalId,
      physicalId,
      logger: this.logger,
      mask: context?.maskSecrets,
      site: ec2InstanceProtectionSite(physicalId, commandRegion),
      reEnable: () => reEnableInstanceApiTermination(this.ec2Client, physicalId),
    },
  });
}

export async function terminateInstance(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context: DeleteContext | undefined,
  flip: ProtectionFlipRecord,
  ssmDocumentNames: readonly string[] = []
): Promise<void> {
  this.logger.debug(`Terminating EC2 Instance ${logicalId}: ${physicalId}`);

  const removeProtection = context?.removeProtection === true;

  // Terminate lags the protection flip-off, so retry its 400 only under --remove-protection.
  const observedOn = removeProtection
    ? await observeThenDisableInstanceApiTermination(this.ec2Client, physicalId, flip, this.logger)
    : false;

  const maxTerminateAttempts = removeProtection ? TERMINATION_PROTECTION_MAX_ATTEMPTS : 1;
  for (let attempt = 1; ; attempt++) {
    throwIfDeadlineExpired();
    try {
      await this.ec2Client.send(new TerminateInstancesCommand({ InstanceIds: [physicalId] }));
      // AWS took the terminate: a later wait failure must not re-enable termination protection.
      flip.deleteAccepted = true;
      this.logger.debug(`Terminate requested for EC2 Instance ${logicalId}, waiting...`);

      if (ssmDocumentNames.length > 0) {
        await this.deleteInstanceSsmAssociationsBestEffort(
          logicalId,
          physicalId,
          ssmDocumentNames,
          maskerOrIdentity(context?.maskSecrets)
        );
      }

      await waitUntilInstanceTerminated(
        deadlineWaiterConfig({
          client: this.ec2Client,
          maxWaitTime: sdkWaiterSeconds('AWS::EC2::Instance', 300_000, 2),
          minDelay: 2,
          maxDelay: 5,
        }),
        { InstanceIds: [physicalId] }
      );

      this.logger.debug(`EC2 Instance ${logicalId} terminated: ${physicalId}`);
      return;
    } catch (error) {
      rethrowIfDeadlineStopped(error);
      if (isGoneAnswer(error, resourceType, physicalId)) {
        const clientRegion = await this.ec2Client.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        if (context?.failedCreateOrphan === true) {
          this.logger.info(
            safeMsg`  EC2 instance ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
          );
        } else {
          this.logger.debug(
            `EC2 Instance ${physicalId} already terminated (not found), treating as success`
          );
        }
        return;
      }
      // Use .detail, not .summary: the substring test matches AWS's own wording.
      const msg = describeAwsFailure(error).detail;
      if (
        removeProtection &&
        isTerminationProtectionPropagationError(msg) &&
        attempt < maxTerminateAttempts
      ) {
        this.logger.debug(
          `Terminate of EC2 Instance ${logicalId} raced the DisableApiTermination flip-off (attempt ${attempt}/${maxTerminateAttempts}); re-flipping and retrying`
        );
        await reDisableInstanceApiTermination(
          this.ec2Client,
          physicalId,
          flip,
          observedOn,
          this.logger
        );
        await deadlineRetrySleep(3000 * attempt, error, (ms) => this.sleep(ms));
        continue;
      }
      const cause = error instanceof Error ? error : undefined;
      const failure = this.wrapDeleteError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to terminate EC2 Instance ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      throw flip.deleteAccepted ? markDeleteAccepted(failure) : failure;
    }
  }
}

export async function getInstanceAttribute(
  this: EC2Provider,
  physicalId: string,
  attributeName: string
): Promise<unknown> {
  const response = await this.ec2Client.send(
    new DescribeInstancesCommand({ InstanceIds: [physicalId] })
  );
  const instance = response.Reservations?.[0]?.Instances?.[0];
  if (!instance) return undefined;
  const attributes = describedInstanceAttributes(physicalId, instance);
  const [head, member, ...rest] = attributeName.split('.');
  if (head === undefined || rest.length > 0 || !Object.hasOwn(attributes, head)) return undefined;
  const value = attributes[head];
  if (member === undefined) return value;
  return typeof value === 'object' && value !== null && Object.hasOwn(value, member)
    ? (value as Record<string, unknown>)[member]
    : undefined;
}

export const instanceLifecycleMethods = {
  readVolumeAttachment,
  attachInstanceVolume,
  detachInstanceVolume,
  waitForVolumeAttachment,
  waitForFailedLaunchTerminated,
  vpcDefaultSecurityGroupId,
  applyInstanceProfileChange,
  shallowEqual,
  deleteInstance,
  terminateInstance,
  getInstanceAttribute,
};
