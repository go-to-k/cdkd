import type { ASGProvider } from '../asg-provider.js';
import {
  UpdateAutoScalingGroupCommand,
  DeleteAutoScalingGroupCommand,
  type DeletionProtection,
  type AutoScalingGroup,
} from '@aws-sdk/client-auto-scaling';
import { DescribeInstancesCommand } from '@aws-sdk/client-ec2';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { markNameTaken } from '../../name-taken.js';
import { markNotGone } from '../../not-gone.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  continueAfterDeadline,
  enclosingDeadlineExpired,
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import {
  disableInstanceApiTermination,
  observeThenDisableInstanceApiTermination,
  reEnableInstanceApiTermination,
} from '../../ec2-termination-protection.js';
import type { SecretMasker } from '../../../types/resource.js';
import {
  PROTECTION_FLIP_REUSE_WINDOW_MS,
  deleteWithProtectionCompensation,
  observeThenDisableProtection,
  protectionFlipKey,
  settleProtectionFlip,
  type ProtectionFlipRecord,
} from '../deletion-protection-compensation.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import {
  autoScalingGroupProtectionSite,
  LaunchedInstanceGoneError,
  GONE_INSTANCE_STATES,
  autoScalingGroupInstanceProtectionSite,
  EC2_INSTANCE_TYPE,
} from './shared.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import { readsStatusAgain, waitReads } from '../../status-read-again.js';
import { endWaitIfInterrupted, isInterruptedWaitError } from '../../interrupt-watch.js';
import {
  readEcsProtection,
  releaseScaleInProtection,
  type EcsProtection,
} from './ecs-managed-protection.js';

export async function deleteImpl(
  this: ASGProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  let current: ProtectionFlipRecord | undefined;
  const removedValue = (): string | undefined =>
    current ? this.removedProtection.get(current) : undefined;
  try {
    await this.deleteGroupUnderCompensation(
      logicalId,
      physicalId,
      resourceType,
      context,
      removedValue,
      (flip) => {
        current = flip;
      }
    );
  } catch (error) {
    if (current) {
      await this.settleInstanceFlips(
        logicalId,
        current,
        error,
        context?.expectedRegion,
        context?.maskSecrets
      );
    }
    throw error;
  }
  if (current) this.releaseInstanceFlips(current, context?.expectedRegion);
}

export async function settleInstanceFlips(
  this: ASGProvider,
  logicalId: string,
  groupFlip: ProtectionFlipRecord,
  error: unknown,
  region: string | undefined,
  mask: MaskerFn | undefined
): Promise<void> {
  const instances = this.groupInstanceFlips.get(groupFlip);
  if (!instances) return;
  for (const [instanceId, flip] of instances) {
    if (groupFlip.deleteAccepted) flip.deleteAccepted = true;
    const released = await settleProtectionFlip({
      registry: this.instanceProtectionFlips,
      key: protectionFlipKey(EC2_INSTANCE_TYPE, instanceId, region),
      flip,
      error,
      compensation: {
        logicalId,
        physicalId: instanceId,
        logger: this.logger,
        mask,
        site: autoScalingGroupInstanceProtectionSite(instanceId, region),
        reEnable: () => this.reEnableLaunchedInstance(instanceId),
      },
    });
    // Forget released records, or a later delete reusing the group record re-writes an already
    // restored guard.
    if (released) instances.delete(instanceId);
  }
}

export async function reEnableLaunchedInstance(
  this: ASGProvider,
  instanceId: string
): Promise<void> {
  try {
    await reEnableInstanceApiTermination(this.getEc2Client(), instanceId);
  } catch (writeError) {
    let state: string | undefined;
    try {
      const response = await this.getEc2Client().send(
        new DescribeInstancesCommand({ InstanceIds: [instanceId] })
      );
      state = response.Reservations?.[0]?.Instances?.[0]?.State?.Name;
    } catch {
      // Unknown state: keep the write's own error.
    }
    if (state !== undefined && GONE_INSTANCE_STATES.has(state)) {
      throw new LaunchedInstanceGoneError(instanceId, state);
    }
    throw writeError;
  }
}

export function releaseInstanceFlips(
  this: ASGProvider,
  groupFlip: ProtectionFlipRecord,
  region: string | undefined
): void {
  for (const instanceId of this.groupInstanceFlips.get(groupFlip)?.keys() ?? []) {
    this.instanceProtectionFlips.release(protectionFlipKey(EC2_INSTANCE_TYPE, instanceId, region));
  }
  this.groupInstanceFlips.delete(groupFlip);
}

export async function deleteGroupUnderCompensation(
  this: ASGProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context: DeleteContext | undefined,
  removedValue: () => string | undefined,
  onFlip: (flip: ProtectionFlipRecord) => void
): Promise<void> {
  await deleteWithProtectionCompensation({
    registry: this.protectionFlips,
    key: protectionFlipKey(resourceType, physicalId, context?.expectedRegion),
    run: (flip) => {
      onFlip(flip);
      return this.deleteOnce(logicalId, physicalId, resourceType, context, flip);
    },
    compensation: {
      logicalId,
      physicalId,
      logger: this.logger,
      mask: context?.maskSecrets,
      site: autoScalingGroupProtectionSite(physicalId, context?.expectedRegion, removedValue),
      reEnable: async () => {
        const value = removedValue();
        if (value === undefined) {
          throw new Error('the DeletionProtection value removed by this run was not recorded');
        }
        if (recordedGroupArn(context) !== undefined) {
          const live = await this.describeGroup(physicalId);
          if (live) assertRecordedGroup(live, context, logicalId, resourceType, physicalId);
        }
        await this.getClient().send(
          new UpdateAutoScalingGroupCommand({
            AutoScalingGroupName: physicalId,
            DeletionProtection: value as DeletionProtection,
          })
        );
      },
    },
  });
}

export async function deleteOnce(
  this: ASGProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context: DeleteContext | undefined,
  flip: ProtectionFlipRecord
): Promise<void> {
  this.logger.debug(`Deleting AutoScalingGroup ${logicalId}: ${physicalId}`);

  if (context?.removeProtection === true) {
    // With a recorded ARN, check the group before lowering anything; a failed read must propagate,
    // never fall back to by-name writes.
    let preRead: Awaited<ReturnType<ASGProvider['describeGroup']>> | 'unread' = 'unread';
    if (recordedGroupArn(context) !== undefined) {
      try {
        preRead = await this.describeGroup(physicalId);
      } catch (readError) {
        const cause = readError instanceof Error ? readError : undefined;
        throw this.wrapCaughtError(
          maskerOrIdentity(context.maskSecrets),
          readError,
          (text) =>
            new ProvisioningError(
              `Failed to delete AutoScalingGroup ${logicalId}: ${text}`,
              resourceType,
              logicalId,
              physicalId,
              cause
            )
        );
      }
      if (preRead) assertRecordedGroup(preRead, context, logicalId, resourceType, physicalId);
    }
    try {
      let observed: string | undefined;
      await observeThenDisableProtection({
        flip,
        logger: this.logger,
        physicalId,
        mask: context?.maskSecrets,
        guardName: 'DeletionProtection',
        observe: async () => {
          const group = preRead === 'unread' ? await this.describeGroup(physicalId) : preRead;
          const value = group?.DeletionProtection;
          observed = typeof value === 'string' && value !== 'none' ? value : undefined;
          return observed !== undefined;
        },
        disable: async () => {
          await this.getClient().send(
            new UpdateAutoScalingGroupCommand({
              AutoScalingGroupName: physicalId,
              DeletionProtection: 'none' as never,
            })
          );
        },
      });
      // Record only an accepted flip and never clear it: a re-entered attempt observes "none" and
      // would lose the original level.
      if (observed !== undefined) this.removedProtection.set(flip, observed);
      this.logger.debug(
        `Disabled DeletionProtection on AutoScalingGroup ${logicalId} before delete`
      );
    } catch (flipError) {
      this.logger.debug(
        maskerOrIdentity(context?.maskSecrets)(
          `Could not disable DeletionProtection on ${physicalId}: ${describeAwsFailure(flipError).detail}`
        )
      );
    }

    // ForceDelete cannot terminate instances with EC2 DisableApiTermination; they orphan unless it
    // is turned off first.
    await this.removeInstanceTerminationProtectionForDelete(
      physicalId,
      logicalId,
      flip,
      context.expectedRegion
    );
  }

  try {
    if (context?.removeProtection !== true && recordedGroupArn(context) !== undefined) {
      const live = await this.describeGroup(physicalId);
      if (live) assertRecordedGroup(live, context, logicalId, resourceType, physicalId);
    }
    if (context?.removeProtection === true) {
      await forceDeleteGroup(this, logicalId, physicalId, {
        mask: maskerOrIdentity(context.maskSecrets),
        assertOwned: (group) =>
          assertRecordedGroup(group, context, logicalId, resourceType, physicalId),
      });
    } else {
      try {
        await this.getClient().send(
          new DeleteAutoScalingGroupCommand({
            AutoScalingGroupName: physicalId,
            ForceDelete: false,
          })
        );
      } catch (refusal) {
        if (!isGroupNotEmptyRefusal(refusal)) throw refusal;
        await scaleInThenDelete(this, logicalId, physicalId, resourceType, context, refusal);
      }
    }
    flip.deleteAccepted = true;

    this.logger.debug(`Successfully initiated deletion of AutoScalingGroup ${logicalId}`);

    await this.waitForGroupDeleted(physicalId);
  } catch (error) {
    if (error instanceof ScaleInRefusal) throw error;
    if (this.isNotFoundError(error)) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`AutoScalingGroup ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete AutoScalingGroup ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}

export async function removeInstanceTerminationProtection(
  this: ASGProvider,
  groupName: string,
  logicalId: string,
  maskSecrets: SecretMasker,
  alreadyFlipped: Set<string>
): Promise<void> {
  const instanceIds = (await this.listGroupInstanceIds(groupName, logicalId, maskSecrets))?.filter(
    (id) => !alreadyFlipped.has(id)
  );
  if (!instanceIds || instanceIds.length === 0) return;

  this.logger.debug(
    `Disabling EC2 termination protection on ${instanceIds.length} instance(s) of AutoScalingGroup ${logicalId} before force delete`
  );
  for (const instanceId of instanceIds) {
    if (await disableInstanceApiTermination(this.getEc2Client(), instanceId, this.logger)) {
      alreadyFlipped.add(instanceId);
    }
  }
}

export async function removeInstanceTerminationProtectionForDelete(
  this: ASGProvider,
  groupName: string,
  logicalId: string,
  groupFlip: ProtectionFlipRecord,
  region: string | undefined
): Promise<void> {
  const instanceIds = await this.listGroupInstanceIds(groupName, logicalId, (text) => text);
  if (!instanceIds || instanceIds.length === 0) return;

  let flips = this.groupInstanceFlips.get(groupFlip);
  if (!flips) {
    flips = new Map();
    this.groupInstanceFlips.set(groupFlip, flips);
  }
  this.logger.debug(
    `Disabling EC2 termination protection on ${instanceIds.length} instance(s) of AutoScalingGroup ${logicalId} before force delete`
  );
  for (const instanceId of instanceIds) {
    const flip = this.instanceProtectionFlips.acquire(
      protectionFlipKey(EC2_INSTANCE_TYPE, instanceId, region),
      PROTECTION_FLIP_REUSE_WINDOW_MS
    );
    flips.set(instanceId, flip);
    await observeThenDisableInstanceApiTermination(
      this.getEc2Client(),
      instanceId,
      flip,
      this.logger
    );
  }
}

export async function listGroupInstanceIds(
  this: ASGProvider,
  groupName: string,
  logicalId: string,
  maskSecrets: SecretMasker
): Promise<string[] | undefined> {
  try {
    const group = await this.describeGroup(groupName);
    return (group?.Instances ?? [])
      .map((i) => i.InstanceId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
  } catch (describeError) {
    this.logger.debug(
      maskSecrets(
        `Could not enumerate instances of AutoScalingGroup ${logicalId} for termination-protection removal: ${describeAwsFailure(describeError).detail}`
      )
    );
    return undefined;
  }
}

export async function waitForGroupDeleted(
  this: ASGProvider,
  groupName: string,
  maxWaitMs = sdkWaitCapMs('AWS::AutoScaling::AutoScalingGroup', 900_000)
): Promise<void> {
  const startTime = Date.now();
  let delay = 5_000;

  while (Date.now() - startTime < maxWaitMs) {
    try {
      const group = await this.describeGroup(groupName);
      if (!group) return;
    } catch (error) {
      if (this.isNotFoundError(error)) return;
      if (!readsStatusAgain(error, this.logger, `AutoScalingGroup ${groupName}`)) throw error;
    }

    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }

  throw new Error(
    `Timed out waiting for AutoScalingGroup ${groupName} to be deleted (15 minute cap)`
  );
}

const GROUP_NOT_EMPTY_ERROR_NAMES = new Set([
  'ResourceInUse',
  'ResourceInUseFault',
  'ScalingActivityInProgress',
  'ScalingActivityInProgressFault',
]);

export function isGroupNotEmptyRefusal(error: unknown): boolean {
  return error instanceof Error && GROUP_NOT_EMPTY_ERROR_NAMES.has(error.name);
}

/** AWS has no error code of its own for this refusal. */
export function isRetentionTriggerRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'ValidationError' &&
    error.message.includes('TerminateHookAbandon')
  );
}

/**
 * AWS refuses ForceDelete while the group retains instances whose termination hook is abandoned, so
 * that refusal alone turns the retention trigger off and deletes again. With `assertOwned`, a failed
 * delete puts the trigger back.
 */
export async function forceDeleteGroup(
  provider: ASGProvider,
  logicalId: string,
  groupName: string,
  options: { mask: SecretMasker; assertOwned?: (group: AutoScalingGroup) => void }
): Promise<void> {
  const forceDelete = async (): Promise<void> => {
    await provider
      .getClient()
      .send(
        new DeleteAutoScalingGroupCommand({ AutoScalingGroupName: groupName, ForceDelete: true })
      );
  };
  const setTrigger = async (TerminateHookAbandon: 'retain' | 'terminate'): Promise<void> => {
    await provider.getClient().send(
      new UpdateAutoScalingGroupCommand({
        AutoScalingGroupName: groupName,
        InstanceLifecyclePolicy: { RetentionTriggers: { TerminateHookAbandon } },
      })
    );
  };
  try {
    await forceDelete();
    return;
  } catch (refusal) {
    if (!isRetentionTriggerRefusal(refusal)) throw refusal;
  }
  const triggerOf = (group: AutoScalingGroup): string | undefined =>
    group.InstanceLifecyclePolicy?.RetentionTriggers?.TerminateHookAbandon;
  if (options.assertOwned) {
    const current = await provider.describeGroup(groupName);
    if (!current) return;
    options.assertOwned(current);
    if (triggerOf(current) === 'terminate') {
      // Changed outside cdkd since the refusal, so it is not cdkd's to put back.
      throwIfDeadlineExpired();
      await forceDelete();
      return;
    }
  }
  throwIfDeadlineExpired();
  try {
    await setTrigger('terminate');
    throwIfDeadlineExpired();
    await forceDelete();
  } catch (error) {
    if (options.assertOwned && !provider.isNotFoundError(error)) {
      try {
        await continueAfterDeadline(async () => {
          // Read first: a lost response hides whether the trigger changed or the delete started.
          const live = await provider.describeGroup(groupName);
          if (!live || live.Status) return;
          options.assertOwned?.(live);
          if (triggerOf(live) === 'terminate') await setTrigger('retain');
        });
      } catch (restoreError) {
        // Another group holds the name: there is nothing of ours to put back.
        if (restoreError instanceof ScaleInRefusal) throw error;
        provider.logger.warn(
          options.mask(
            `The delete of AutoScalingGroup ${logicalId} failed after cdkd set its TerminateHookAbandon retention trigger to terminate, and setting it back to retain failed: ${describeAwsFailure(restoreError).summary}. Set it back (UpdateAutoScalingGroup) if the group is to keep running.`
          )
        );
      }
    }
    throw error;
  }
}

/** Terminal. The message may carry only the logical id, instance ids and capacities (no secrets). */
export class ScaleInRefusal extends ProvisioningError {
  constructor(
    message: string,
    resourceType: string,
    logicalId: string,
    physicalId: string,
    cause?: Error
  ) {
    super(message, resourceType, logicalId, physicalId, cause);
    this.name = 'ScaleInRefusal';
    Object.setPrototypeOf(this, ScaleInRefusal.prototype);
    markNonRetryable(this);
  }
}

export const SCALE_IN_WAIT_MS = 900_000;
/** Polls in which a read may still show a protection cdkd just turned off. */
const RELEASE_LAG_POLLS = 4;
/** Polls at 5 to 15 s: well past the 30 s ECS gives a container to stop by default. */
const AGENT_GONE_POLLS = 6;

type GroupInstance = {
  InstanceId?: string | undefined;
  LifecycleState?: string | undefined;
  ProtectedFromScaleIn?: boolean | undefined;
};

export function instancesScaleInCannotTerminate(
  instances: readonly GroupInstance[]
): GroupInstance[] {
  return instances.filter((instance) => {
    const state = instance.LifecycleState ?? '';
    if (state === 'Terminating:Retained') return true;
    if (state.startsWith('Terminat') || state.startsWith('Detach')) return false;
    return (
      instance.ProtectedFromScaleIn === true || state === 'Standby' || state === 'EnteringStandby'
    );
  });
}

const STUCK_REMEDY =
  'Turn their scale-in protection off (SetInstanceProtection), take them out of Standby, or terminate a retained one (TerminateInstanceInAutoScalingGroup), then re-run.';

function recordedGroupArn(context: DeleteContext | undefined): string | undefined {
  const recorded = context?.recordedAttributes;
  const value = recorded?.['Arn'] ?? recorded?.['AutoScalingGroupARN'];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Never print either ARN (embeds a possibly secret name) or suggest --remove-protection:
 * ForceDelete would delete this group too.
 */
export function assertRecordedGroup(
  group: { AutoScalingGroupARN?: string | undefined },
  context: DeleteContext | undefined,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  cause?: Error
): void {
  const recordedArn = recordedGroupArn(context);
  if (
    recordedArn === undefined ||
    typeof group.AutoScalingGroupARN !== 'string' ||
    group.AutoScalingGroupARN === recordedArn
  ) {
    return;
  }
  throw markNameTaken(
    new ScaleInRefusal(
      `Cannot delete AutoScalingGroup ${logicalId}: the live group of that name is not the one cdkd created (its ARN differs from the recorded one), so cdkd leaves it alone. Check which group the stack owns before deleting anything by hand.`,
      resourceType,
      logicalId,
      physicalId,
      cause
    )
  );
}

function capacityOf(group: {
  MinSize?: number | undefined;
  MaxSize?: number | undefined;
  DesiredCapacity?: number | undefined;
}): string {
  return `MinSize ${group.MinSize ?? '?'} / MaxSize ${group.MaxSize ?? '?'} / DesiredCapacity ${group.DesiredCapacity ?? '?'}`;
}

function describeInstances(instances: readonly GroupInstance[]): string {
  return instances
    .map((i) => `${i.InstanceId ?? '<unknown>'} (${i.LifecycleState ?? 'unknown state'})`)
    .join(', ');
}

/** --remove-protection exists only on `cdkd destroy` / `cdkd state destroy`. */
function forceDeleteRemedy(context: DeleteContext | undefined): string {
  return context?.stackDestroy === true
    ? ' Or re-run the destroy with --remove-protection, which deletes the group with ForceDelete and terminates its instances.'
    : '';
}

/**
 * Scale in, not ForceDelete, so lifecycle hooks run; never empty a group whose DeletionProtection
 * forbids it.
 */
export async function scaleInThenDelete(
  provider: ASGProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context: DeleteContext | undefined,
  refusal: unknown
): Promise<void> {
  const mask = maskerOrIdentity(context?.maskSecrets);
  const refusalCause = refusal instanceof Error ? refusal : undefined;
  // Construct each ScaleInRefusal at its own site so the secret-mask critic sees every error
  // construction.
  let scaledFrom: string | undefined;
  let released = 0;
  const refusalText = (text: string): string =>
    mask(
      `Cannot delete AutoScalingGroup ${logicalId}: ${text}${
        scaledFrom === undefined
          ? ''
          : ` The group stays at capacity 0; before cdkd scaled it in it had ${scaledFrom}. Set that back (UpdateAutoScalingGroup) if the group is to keep running.`
      }${
        released === 0
          ? ''
          : ` cdkd also turned off the scale-in protection of ${released} instance(s); turn it back on (SetInstanceProtection) if the group is to keep running.`
      }${forceDeleteRemedy(context)}`
    );
  const deadlineText = (scaled: boolean, note = ''): string =>
    refusalText(
      scaled
        ? `the per-resource timeout (--resource-timeout) ran out while its instances drained after scaling it to 0${note}, so cdkd sent no delete. Re-run once they have terminated.`
        : 'the per-resource timeout (--resource-timeout) ran out before cdkd could scale it to 0; nothing was changed. Re-run the delete.'
    );

  const interruptedText = (before: string): string =>
    refusalText(
      `a Ctrl-C ended the scale-in before ${before}, so cdkd sent no delete. Re-run the delete.`
    );

  const group = await provider.describeGroup(physicalId);
  if (!group) return;
  assertRecordedGroup(group, context, logicalId, resourceType, physicalId, refusalCause);
  const protection = group.DeletionProtection;
  if (typeof protection === 'string' && protection !== 'none') throw refusal;
  const stuck = instancesScaleInCannotTerminate(group.Instances ?? []);
  const ecs = stuck.length > 0 ? await readEcsProtection(provider, group, stuck) : undefined;
  let toRelease = ecs?.kind === 'idle' || ecs?.kind === 'stopping' ? ecs.instanceIds : [];
  if (stuck.length > toRelease.length) {
    throw new ScaleInRefusal(
      refusalText(
        `scaling it to 0 cannot terminate ${stuck.length} instance(s) protected from scale in, in Standby or retained: ${describeInstances(stuck)}.${ecs?.kind === 'held' ? ` ECS manages this group, and ${ecs.explanation}.` : ''} ${STUCK_REMEDY}`
      ),
      resourceType,
      logicalId,
      physicalId,
      refusalCause
    );
  }
  const warmPool = group.WarmPoolConfiguration;
  if (warmPool && warmPool.Status !== 'PendingDelete') {
    throw new ScaleInRefusal(
      refusalText(
        'it has a warm pool, which a delete without ForceDelete cannot remove. Delete the warm pool (DeleteWarmPool), then re-run.'
      ),
      resourceType,
      logicalId,
      physicalId,
      refusalCause
    );
  }

  // The resource deadline does not cancel this call: never outlive it or start an irreversible
  // step after it expires.
  const budgetMs = Math.min(SCALE_IN_WAIT_MS, enclosingDeadlineRemainingMs());
  const startTime = Date.now();
  const withinBudget = (): boolean =>
    Date.now() - startTime < budgetMs && !enclosingDeadlineExpired();
  let delay = 5_000;
  const pause = async (): Promise<void> => {
    await provider.sleep(delay);
    delay = Math.min(delay * 2, 15_000);
  };

  if (group.MinSize !== 0 || group.MaxSize !== 0 || group.DesiredCapacity !== 0) {
    const draining = (group.Instances ?? []).filter(
      (i) => !(i.LifecycleState ?? '').startsWith('Terminat')
    ).length;
    provider.logger.info(
      mask(
        `Scaling AutoScalingGroup ${logicalId} to 0 and waiting for its ${draining} instance(s) to terminate before deleting it (it had ${capacityOf(group)})`
      )
    );
    // Zero MaxSize too, so no policy or scheduled action relaunches; AWS refuses with
    // ScalingActivityInProgress during a launch.
    for (;;) {
      throwIfDeadlineExpired();
      if (enclosingDeadlineExpired()) {
        throw new ScaleInRefusal(
          deadlineText(false),
          resourceType,
          logicalId,
          physicalId,
          refusalCause
        );
      }
      try {
        throwIfDeadlineExpired();
        await provider.getClient().send(
          new UpdateAutoScalingGroupCommand({
            AutoScalingGroupName: physicalId,
            MinSize: 0,
            MaxSize: 0,
            DesiredCapacity: 0,
          })
        );
        scaledFrom = capacityOf(group);
        break;
      } catch (error) {
        if (!isGroupNotEmptyRefusal(error)) throw error;
        if (enclosingDeadlineExpired()) {
          const cause = error instanceof Error ? error : undefined;
          throw new ScaleInRefusal(deadlineText(false), resourceType, logicalId, physicalId, cause);
        }
        if (!withinBudget()) throw error;
        await pause();
      }
    }
  }

  if (toRelease.length > 0) {
    const held: { instances: readonly GroupInstance[] } = { instances: stuck };
    let agentGonePolls = 0;
    const protectionRead = `AutoScalingGroup ${logicalId} scale-in protection read`;
    try {
      // The scale to 0 can wait minutes for a scaling activity, so a task may have started since.
      for (;;) {
        let live: Awaited<ReturnType<typeof provider.describeGroup>>;
        try {
          live = await provider.describeGroup(physicalId);
        } catch (error) {
          if (!withinBudget() || !readsStatusAgain(error, provider.logger, logicalId)) throw error;
          endWaitIfInterrupted(protectionRead);
          await pause();
          continue;
        }
        if (!live) return;
        assertRecordedGroup(live, context, logicalId, resourceType, physicalId, refusalCause);
        held.instances = instancesScaleInCannotTerminate(live.Instances ?? []);
        let answer: EcsProtection =
          held.instances.length === 0
            ? { kind: 'idle', instanceIds: [] }
            : await readEcsProtection(provider, live, held.instances);
        // A disconnected agent (a stack delete removes its route first) can never confirm the stop of
        // a task that ECS has marked to stop.
        agentGonePolls = answer.kind === 'stopping' && answer.agentGone ? agentGonePolls + 1 : 0;
        if (answer.kind === 'stopping' && agentGonePolls > AGENT_GONE_POLLS) {
          provider.logger.warn(
            mask(
              `AutoScalingGroup ${logicalId}: ${answer.explanation}. The ECS agent there is disconnected and cannot confirm the stop, so cdkd goes on without it`
            )
          );
          answer = { kind: 'idle', instanceIds: answer.instanceIds };
        }
        throwIfDeadlineExpired();
        // A release past the budget would strip the protection and then not delete the group.
        if (answer.kind === 'idle' && (withinBudget() || answer.instanceIds.length === 0)) {
          toRelease = answer.instanceIds;
          break;
        }
        const readAgain =
          answer.kind === 'stopping' || (answer.kind === 'held' && answer.transient === true);
        if (answer.kind === 'held' && readAgain) {
          endWaitIfInterrupted(protectionRead);
        }
        if (!readAgain || !withinBudget()) {
          throw new ScaleInRefusal(
            refusalText(
              `after scaling it to 0, ${held.instances.length} instance(s) stay protected from scale in, in Standby or retained: ${describeInstances(held.instances)}.${answer.kind === 'not-ecs' || answer.kind === 'idle' ? '' : ` ECS manages this group, and ${answer.explanation}.`} ${STUCK_REMEDY}`
            ),
            resourceType,
            logicalId,
            physicalId,
            refusalCause
          );
        }
        await pause();
      }
      if (toRelease.length > 0) {
        provider.logger.info(
          mask(
            `Turning off the scale-in protection ECS left on ${toRelease.length} idle instance(s) of AutoScalingGroup ${logicalId}`
          )
        );
        await releaseScaleInProtection(provider, physicalId, toRelease, (count) => {
          released += count;
        });
      }
    } catch (error) {
      if (error instanceof ScaleInRefusal) throw error;
      const cause = error instanceof Error ? error : undefined;
      if (enclosingDeadlineExpired()) {
        throw new ScaleInRefusal(
          refusalText(
            'the per-resource timeout (--resource-timeout) ran out after scaling it to 0, before cdkd had turned off the scale-in protection ECS left on its instances. Re-run the delete.'
          ),
          resourceType,
          logicalId,
          physicalId,
          cause
        );
      }
      if (isInterruptedWaitError(error)) {
        throw new ScaleInRefusal(
          interruptedText('cdkd had turned off the scale-in protection ECS left on its instances'),
          resourceType,
          logicalId,
          physicalId,
          cause
        );
      }
      // The error can be about an instance that left, so only a read proves the group gone.
      if (provider.isNotFoundError(error) && !(await provider.describeGroup(physicalId))) return;
      throw new ScaleInRefusal(
        refusalText(
          `after scaling it to 0, cdkd could not turn off the scale-in protection of ${describeInstances(held.instances)}: ${describeAwsFailure(error).summary}. ${STUCK_REMEDY}`
        ),
        resourceType,
        logicalId,
        physicalId,
        cause
      );
    }
  }

  let remaining: GroupInstance[] = group.Instances ?? [];
  let raisedPolls = 0;
  let lagPolls = toRelease.length > 0 ? RELEASE_LAG_POLLS : 0;
  const reads = waitReads(
    provider.logger,
    `AutoScalingGroup ${logicalId}`,
    'ends-on-interrupt',
    mask
  );
  while (withinBudget()) {
    throwIfDeadlineExpired();
    await pause();
    let read: { readonly value: Awaited<ReturnType<typeof provider.describeGroup>> } | undefined;
    try {
      read = await reads.answer(() => provider.describeGroup(physicalId));
    } catch (error) {
      if (!isInterruptedWaitError(error)) throw error;
      const cause = error instanceof Error ? error : undefined;
      throw new ScaleInRefusal(
        interruptedText('its instances had terminated'),
        resourceType,
        logicalId,
        physicalId,
        cause
      );
    }
    if (read === undefined) continue;
    const current = read.value;
    if (!current) return;
    assertRecordedGroup(current, context, logicalId, resourceType, physicalId, refusalCause);
    // Require two polls in a row: one read can lag the update.
    const raised = current.MinSize !== 0 || current.MaxSize !== 0 || current.DesiredCapacity !== 0;
    raisedPolls = raised ? raisedPolls + 1 : 0;
    if (raisedPolls >= 2) {
      throw new ScaleInRefusal(
        refusalText(
          `its capacity was raised again to ${capacityOf(current)} while it drained after scaling it to 0. Stop whatever raises it (a scheduled action, another tool), then re-run.`
        ),
        resourceType,
        logicalId,
        physicalId,
        refusalCause
      );
    }
    remaining = current.Instances ?? [];
    if (remaining.length > 0) {
      const lagging = lagPolls-- > 0;
      const nowStuck = instancesScaleInCannotTerminate(remaining).filter(
        (i) =>
          !(lagging && i.LifecycleState === 'InService' && toRelease.includes(i.InstanceId ?? ''))
      );
      if (nowStuck.length === remaining.length) {
        throw new ScaleInRefusal(
          refusalText(
            `after scaling it to 0, ${nowStuck.length} instance(s) are protected from scale in, in Standby or retained: ${describeInstances(nowStuck)}. ${STUCK_REMEDY}`
          ),
          resourceType,
          logicalId,
          physicalId,
          refusalCause
        );
      }
      continue;
    }
    if (enclosingDeadlineExpired()) break;
    try {
      throwIfDeadlineExpired();
      await provider.getClient().send(
        new DeleteAutoScalingGroupCommand({
          AutoScalingGroupName: physicalId,
          ForceDelete: false,
        })
      );
      return;
    } catch (error) {
      // AWS can still refuse the delete briefly after the last instance leaves (pending Spot
      // requests, scaling activity).
      if (!isGroupNotEmptyRefusal(error)) throw error;
    }
  }
  if (enclosingDeadlineExpired()) {
    throw new ScaleInRefusal(
      deadlineText(true, reads.note()),
      resourceType,
      logicalId,
      physicalId,
      refusalCause
    );
  }
  const minutes = Math.max(1, Math.round(budgetMs / 60_000));
  throw new ScaleInRefusal(
    refusalText(
      remaining.length > 0 && reads.note() !== ''
        ? `cdkd could not read whether its instances terminated within ${minutes} minutes of scaling it to 0${reads.note()}; last seen in the group: ${describeInstances(remaining)}. Re-run once they have terminated.`
        : remaining.length > 0
          ? `its instances did not terminate within ${minutes} minutes of scaling it to 0; still in the group: ${describeInstances(remaining)}. A termination lifecycle hook holds an instance until the hook is completed or times out; complete it, then re-run.`
          : `AWS still refused the delete ${minutes} minutes after scaling it to 0 (a scaling activity or a pending Spot request). Re-run once the group's activity has finished.`
    ),
    resourceType,
    logicalId,
    physicalId,
    refusalCause
  );
}
