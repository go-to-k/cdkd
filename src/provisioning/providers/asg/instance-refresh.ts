import type { RollingSignalWatch } from '../../../types/resource.js';
import type { ASGProvider } from '../asg-provider.js';
import {
  CancelInstanceRefreshCommand,
  DescribeInstanceRefreshesCommand,
  StartInstanceRefreshCommand,
  type RefreshPreferences,
} from '@aws-sdk/client-auto-scaling';
import { describeAwsFailure, describeAwsStatusReason } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import {
  isRetryableTransientError,
  markNonRetryable,
} from '../../../deployment/retryable-errors.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { resolvedResourceTimeoutMs } from '../../resource-timeout-registry.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import {
  INSTANCE_REFRESH_TRIGGER_PROPERTIES,
  REPLACEMENT_TRIGGER_PROPERTIES,
  changedTriggers,
  rollingUpdatePolicy,
  willReplaceGroup,
} from './update-policy.js';
import {
  throwIfDeadlineExpired,
  continueAfterDeadline,
  deadlineRetrySleep,
  isResourceDeadlineStop,
} from '../../../deployment/resource-deadline.js';

/**
 * Never use AWS refresh rollback: its "previous" config is already the new one. The deploy
 * rollback reverts the group instead.
 */

export type InstanceRefreshSelection =
  | { kind: 'none' }
  | { kind: 'conflict' }
  | { kind: 'rolling'; policy: Readonly<Record<string, unknown>>; triggers: string[] }
  | { kind: 'instance-refresh'; policy: Readonly<Record<string, unknown>>; triggers: string[] };

export function selectInstanceRefresh(
  updatePolicy: Readonly<Record<string, unknown>> | undefined,
  properties: Readonly<Record<string, unknown>>,
  previousProperties: Readonly<Record<string, unknown>>,
  unsettled?: ReadonlySet<string>
): InstanceRefreshSelection {
  // A trigger left unsettled by a failed refresh counts as changed: the record may already equal
  // the template while instances still run either configuration.
  const triggersOf = (keys: readonly string[]): string[] => {
    const moved = changedTriggers(keys, properties, previousProperties);
    return keys.filter((key) => moved.includes(key) || unsettled?.has(key) === true);
  };
  if (updatePolicy === undefined) return { kind: 'none' };
  const refreshBlock = objectAt(updatePolicy, 'AutoScalingInstanceRefresh');
  const rolling = rollingUpdatePolicy(updatePolicy);
  const rollingDeclared = objectAt(updatePolicy, 'AutoScalingRollingUpdate') !== undefined;
  if (refreshBlock !== undefined && rollingDeclared) return { kind: 'conflict' };
  if (refreshBlock !== undefined && !willReplaceGroup(updatePolicy)) {
    const triggers = triggersOf(INSTANCE_REFRESH_TRIGGER_PROPERTIES);
    return triggers.length > 0
      ? { kind: 'instance-refresh', policy: refreshBlock, triggers }
      : { kind: 'none' };
  }
  if (rolling !== undefined) {
    const triggers = triggersOf(REPLACEMENT_TRIGGER_PROPERTIES);
    return triggers.length > 0 ? { kind: 'rolling', policy: rolling, triggers } : { kind: 'none' };
  }
  return { kind: 'none' };
}

function objectAt(
  bag: Readonly<Record<string, unknown>>,
  key: string
): Readonly<Record<string, unknown>> | undefined {
  const value = bag[key];
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** UpdatePolicy is not intrinsic-resolved and a template may quote numbers. */
export function policyInteger(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

export function pauseTimeSeconds(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(value.trim());
  if (match === null || (match[1] ?? match[2] ?? match[3]) === undefined) return undefined;
  return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
}

/**
 * Round so a batch never exceeds MaxBatchSize or breaks MinInstancesInService; SkipMatching off
 * since CloudFormation replaces all.
 */
export function rollingRefreshPreferences(
  rolling: Readonly<Record<string, unknown>>,
  desired: number,
  ignored: (member: string) => void
): RefreshPreferences {
  const batch = readInteger(rolling, 'MaxBatchSize', 1, ignored);
  const minInService = readInteger(rolling, 'MinInstancesInService', 0, ignored);
  const waitOnSignals =
    rolling['WaitOnResourceSignals'] === true || rolling['WaitOnResourceSignals'] === 'true';
  const pauseRaw = rolling['PauseTime'];
  let warmup = pauseTimeSeconds(pauseRaw);
  if (warmup === undefined) {
    if (pauseRaw !== undefined) ignored('PauseTime');
    warmup = waitOnSignals ? 300 : 0;
  }
  for (const member of [
    'MinActiveInstancesPercent',
    'MinSuccessfulInstancesPercent',
    'SuspendProcesses',
  ]) {
    if (rolling[member] !== undefined) ignored(member);
  }
  const size = Math.max(desired, 1);
  const perBatch = Math.max(batch, 1);
  if (minInService < size) {
    const k = Math.min(perBatch, size - minInService);
    return {
      MinHealthyPercentage: Math.floor((100 * (size - k)) / size),
      MaxHealthyPercentage: 100,
      InstanceWarmup: warmup,
      SkipMatching: false,
    };
  }
  return {
    MinHealthyPercentage: 100,
    MaxHealthyPercentage: Math.min(200, 100 + Math.ceil((100 * Math.min(perBatch, size)) / size)),
    InstanceWarmup: warmup,
    SkipMatching: false,
  };
}

function readInteger(
  bag: Readonly<Record<string, unknown>>,
  key: string,
  fallback: number,
  ignored: (member: string) => void
): number {
  const raw = bag[key];
  if (raw === undefined) return fallback;
  const value = policyInteger(raw);
  if (value === undefined) {
    ignored(key);
    return fallback;
  }
  return value;
}

export function declaredRefresh(
  block: Readonly<Record<string, unknown>>,
  maintenancePolicy: unknown,
  ignored: (member: string) => void
): { strategy: 'Rolling' | 'ReplaceRootVolume'; preferences: RefreshPreferences } {
  const strategyRaw = block['Strategy'];
  const strategy = strategyRaw === 'ReplaceRootVolume' ? 'ReplaceRootVolume' : 'Rolling';
  if (
    strategyRaw !== undefined &&
    strategyRaw !== 'Rolling' &&
    strategyRaw !== 'ReplaceRootVolume'
  ) {
    ignored('Strategy');
  }
  const prefs = objectAt(block, 'Preferences') ?? {};
  const maintenance =
    typeof maintenancePolicy === 'object' && maintenancePolicy !== null
      ? (maintenancePolicy as Record<string, unknown>)
      : {};
  const integerPref = (key: string): number | undefined => {
    if (prefs[key] === undefined) return undefined;
    const value = policyInteger(prefs[key]);
    if (value === undefined) ignored(`Preferences.${key}`);
    return value;
  };
  const enumPref = (key: string, allowed: readonly string[]): string | undefined => {
    const value = prefs[key];
    if (value === undefined) return undefined;
    if (typeof value === 'string' && allowed.includes(value)) return value;
    ignored(`Preferences.${key}`);
    return undefined;
  };
  const min =
    integerPref('MinHealthyPercentage') ??
    policyInteger(maintenance['MinHealthyPercentage']) ??
    (strategy === 'Rolling' ? 100 : 90);
  const max =
    integerPref('MaxHealthyPercentage') ??
    policyInteger(maintenance['MaxHealthyPercentage']) ??
    (strategy === 'Rolling' ? 110 : 100);
  const warmup = integerPref('InstanceWarmup');
  const bake = integerPref('BakeTime');
  const checkpointDelay = integerPref('CheckpointDelay');
  let checkpoints: number[] | undefined;
  if (prefs['CheckpointPercentages'] !== undefined) {
    const raw = prefs['CheckpointPercentages'];
    const parsed = Array.isArray(raw) ? raw.map(policyInteger) : [undefined];
    if (parsed.every((p): p is number => p !== undefined)) checkpoints = parsed;
    else ignored('Preferences.CheckpointPercentages');
  }
  let skipMatching = true;
  if (prefs['SkipMatching'] !== undefined) {
    const raw = prefs['SkipMatching'];
    if (raw === true || raw === 'true') skipMatching = true;
    else if (raw === false || raw === 'false') skipMatching = false;
    else ignored('Preferences.SkipMatching');
  }
  const scaleIn = enumPref('ScaleInProtectedInstances', ['Refresh', 'Ignore', 'Wait']);
  const standby = enumPref('StandbyInstances', ['Terminate', 'Ignore', 'Wait']);
  let alarms: string[] | undefined;
  const alarmSpec = objectAt(prefs, 'AlarmSpecification');
  if (prefs['AlarmSpecification'] !== undefined) {
    const raw = alarmSpec?.['Alarms'];
    if (Array.isArray(raw) && raw.every((a): a is string => typeof a === 'string')) alarms = raw;
    else ignored('Preferences.AlarmSpecification');
  }
  return {
    strategy,
    preferences: {
      MinHealthyPercentage: min,
      MaxHealthyPercentage: max,
      SkipMatching: skipMatching,
      ...(warmup !== undefined && { InstanceWarmup: warmup }),
      ...(bake !== undefined && { BakeTime: bake }),
      ...(checkpointDelay !== undefined && { CheckpointDelay: checkpointDelay }),
      ...(checkpoints !== undefined && { CheckpointPercentages: checkpoints }),
      ...(scaleIn !== undefined && {
        ScaleInProtectedInstances: scaleIn as RefreshPreferences['ScaleInProtectedInstances'],
      }),
      ...(standby !== undefined && {
        StandbyInstances: standby as RefreshPreferences['StandbyInstances'],
      }),
      ...(alarms !== undefined && { AlarmSpecification: { Alarms: alarms } }),
    },
  };
}

export const INSTANCE_REFRESH_POLL_MS = 15_000;

const ACTIVE_STATUSES = new Set([
  'Pending',
  'InProgress',
  'Cancelling',
  'RollbackInProgress',
  'Baking',
]);

export interface InstanceRefreshRun {
  logicalId: string;
  physicalId: string;
  resourceType: string;
  selection: Extract<InstanceRefreshSelection, { kind: 'rolling' | 'instance-refresh' }>;
  properties: Readonly<Record<string, unknown>>;
  replayingState: boolean;
  markUnsettled?: ((propertyName: string) => void) | undefined;
  startedAt?: number | undefined;
  mask: MaskerFn;
  rollingSignals?: RollingSignalWatch | undefined;
}

/**
 * Stays a margin inside the resource timeout so the wait can cancel its refresh before the
 * engine's deadline abandons it.
 */
export function refreshWaitCapMs(resourceType: string, elapsedMs = 0): number {
  const timeoutMs = resolvedResourceTimeoutMs(resourceType) ?? 30 * 60 * 1000;
  const marginMs = Math.min(2 * 60_000, Math.floor(timeoutMs / 10));
  return Math.max(0, timeoutMs - marginMs - Math.max(0, elapsedMs));
}

const START_ATTEMPTS = 3;

/**
 * Throws non-retryable, else withRetry re-runs the update into InstanceRefreshInProgress. Cancel
 * only the refresh started here.
 */
export async function runInstanceRefresh(
  provider: ASGProvider,
  run: InstanceRefreshRun
): Promise<void> {
  const { logicalId, physicalId, resourceType, selection, mask } = run;
  const wrapRefreshError = (text: string, cause?: Error): ProvisioningError =>
    markNonRetryable(
      new ProvisioningError(
        mask(`Failed to update AutoScalingGroup ${logicalId}: ${text}`),
        resourceType,
        logicalId,
        physicalId,
        cause
      )
    );

  const ignored: string[] = [];
  let strategy: 'Rolling' | 'ReplaceRootVolume' = 'Rolling';
  let preferences: RefreshPreferences;
  let signals: RollingSignalWatch | undefined;
  if (selection.kind === 'rolling') {
    const group = await describeQuietly(provider, physicalId, mask);
    if (group !== undefined && (group.Instances ?? []).length === 0 && !group.DesiredCapacity) {
      provider.logger.debug(
        mask(
          `AutoScalingGroup ${logicalId} has no instances; the rolling update has nothing to replace`
        )
      );
      return;
    }
    const desired =
      group?.DesiredCapacity ??
      policyInteger(run.properties['DesiredCapacity']) ??
      policyInteger(run.properties['MinSize']) ??
      1;
    preferences = rollingRefreshPreferences(selection.policy, desired, (m) => ignored.push(m));
    // SkipMatching compares only launch templates and instance types, so use it only when the
    // revert moves nothing else.
    if (
      run.replayingState &&
      selection.triggers.every(
        (key) => key === 'LaunchTemplate' || key === 'MixedInstancesPolicy'
      ) &&
      (run.properties['LaunchTemplate'] != null || run.properties['MixedInstancesPolicy'] != null)
    ) {
      preferences = { ...preferences, SkipMatching: true };
    }
    const waitsOnSignals =
      selection.policy['WaitOnResourceSignals'] === true ||
      selection.policy['WaitOnResourceSignals'] === 'true';
    // A rolling refresh leaves scale-in protected instances, so they send no signal.
    if (waitsOnSignals && run.rollingSignals !== undefined && !run.replayingState) {
      const replaced = Math.min(
        desired,
        (group?.Instances ?? []).filter(
          (i) => i.LifecycleState === 'InService' && i.ProtectedFromScaleIn !== true
        ).length
      );
      signals =
        replaced > 0 && (await run.rollingSignals.arm(replaced)) ? run.rollingSignals : undefined;
    }
    if (
      waitsOnSignals &&
      signals === undefined &&
      !run.replayingState &&
      run.rollingSignals !== undefined
    ) {
      provider.logger.warn(
        mask(
          `${logicalId}: UpdatePolicy AutoScalingRollingUpdate WaitOnResourceSignals is not honored this time (the signal receiver could not take the wait, or no instance is in service); cdkd waits PauseTime after each new instance is in service instead.`
        )
      );
    } else if (waitsOnSignals && signals === undefined && !run.replayingState) {
      provider.logger.warn(
        mask(
          `${logicalId}: UpdatePolicy AutoScalingRollingUpdate WaitOnResourceSignals is not honored (no signed cfn-signal --resource for it reaches the stack's CloudFormation signal receiver; CDK: initOptions.includeRole: true); cdkd waits PauseTime after each new instance is in service instead.`
        )
      );
    }
  } else {
    const declared = declaredRefresh(
      selection.policy,
      run.properties['InstanceMaintenancePolicy'],
      (m) => ignored.push(m)
    );
    strategy = declared.strategy;
    preferences = declared.preferences;
    // A revert must not stop at checkpoints or alarms: the alarm may be what failed the forward
    // refresh.
    if (run.replayingState) {
      const {
        AlarmSpecification: _alarms,
        CheckpointPercentages: _checkpoints,
        CheckpointDelay: _delay,
        ...kept
      } = preferences;
      preferences = kept;
    }
  }
  const policyName =
    selection.kind === 'rolling' ? 'AutoScalingRollingUpdate' : 'AutoScalingInstanceRefresh';
  if (ignored.length > 0) {
    provider.logger.info(
      mask(`${logicalId}: UpdatePolicy ${policyName} ${ignored.join(', ')} not applied by cdkd.`)
    );
  }

  const startOnce = async (): Promise<string> => {
    const response = await provider.getClient().send(
      new StartInstanceRefreshCommand({
        AutoScalingGroupName: physicalId,
        Strategy: strategy,
        Preferences: preferences,
      })
    );
    const id = response.InstanceRefreshId;
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error('StartInstanceRefresh returned no InstanceRefreshId');
    }
    return id;
  };
  // Retry throttles here: the update already landed and the final error is non-retryable.
  const start = async (): Promise<string> => {
    for (let attempt = 1; ; attempt++) {
      try {
        throwIfDeadlineExpired();
        return await startOnce();
      } catch (error) {
        const transient = error instanceof Error && isRetryableTransientError(error, error.message);
        if (!transient || attempt >= START_ATTEMPTS) throw error;
        await deadlineRetrySleep(2_000 * attempt, error, (ms) => provider.sleep(ms));
      }
    }
  };
  for (const key of selection.triggers) run.markUnsettled?.(key);
  let refreshId: string;
  try {
    try {
      refreshId = await start();
    } catch (error) {
      if (!isNamed(error, 'InstanceRefreshInProgressFault') || !run.replayingState) throw error;
      const active = await activeRefreshId(provider, physicalId);
      const ours = provider.startedRefreshes.get(physicalId);
      if (typeof active !== 'string' || ours === undefined || active !== ours) throw error;
      provider.logger.info(
        mask(
          `${logicalId}: cancelling instance refresh ${active}, still running from the failed deploy, before reverting the group.`
        )
      );
      await cancelIfActive(provider, logicalId, physicalId, active, mask, true);
      await settleActiveRefresh(provider, physicalId, logicalId);
      refreshId = await start();
    }
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    if (isNamed(error, 'InstanceRefreshInProgressFault')) {
      throw wrapRefreshError(
        `an instance refresh is already running on the group, and AWS runs one at a time. Wait for it to finish or cancel it, then ${run.replayingState ? 'run the rollback again' : 'deploy again'}.`,
        cause
      );
    }
    const failure = describeAwsFailure(error);
    provider.logger.debug(
      mask(`AutoScalingGroup ${logicalId} StartInstanceRefresh failed: ${failure.detail}`)
    );
    throw wrapRefreshError(`could not start the instance refresh: ${failure.summary}`, cause);
  }
  provider.startedRefreshes.set(physicalId, refreshId);
  provider.logger.info(
    mask(
      `${logicalId}: UpdatePolicy ${policyName}: instance refresh ${refreshId} started (${selection.triggers.join(', ')} changed; MinHealthyPercentage ${preferences.MinHealthyPercentage}, MaxHealthyPercentage ${preferences.MaxHealthyPercentage}${preferences.InstanceWarmup !== undefined ? `, InstanceWarmup ${preferences.InstanceWarmup}s` : ''}).`
    )
  );
  if (process.env['CDKD_NO_WAIT'] === 'true') {
    provider.logger.info(
      mask(
        `${logicalId}: --no-wait: not waiting for the instance refresh; its outcome is not checked.`
      )
    );
    return;
  }

  const capMs = refreshWaitCapMs(
    resourceType,
    run.startedAt !== undefined ? Date.now() - run.startedAt : 0
  );
  const maxPolls = Math.max(1, Math.ceil(capMs / INSTANCE_REFRESH_POLL_MS));
  const watch = startInterruptWatch(`The instance refresh of AutoScalingGroup ${logicalId}`);
  try {
    for (let poll = 0; poll < maxPolls; poll++) {
      for (let slept = 0; slept < INSTANCE_REFRESH_POLL_MS; slept += 1_000) {
        if (watch.isInterrupted()) {
          await cancelIfActive(provider, logicalId, physicalId, refreshId, mask, true);
          throw watch.onInterrupted();
        }
        await provider.sleep(1_000);
      }
      if (watch.isInterrupted()) {
        await cancelIfActive(provider, logicalId, physicalId, refreshId, mask, true);
        throw watch.onInterrupted();
      }
      const read = await readRefresh(provider, physicalId, refreshId);
      if (read === undefined) {
        provider.logger.debug(
          mask(`DescribeInstanceRefreshes for AutoScalingGroup ${logicalId} failed`)
        );
        continue;
      }
      if (read.status === 'Successful') {
        provider.logger.info(mask(`${logicalId}: instance refresh ${refreshId} succeeded.`));
        if (signals !== undefined) {
          try {
            await signals.awaitAll((preferences.InstanceWarmup ?? 300) * 1000);
          } catch (error) {
            const failure = describeAwsFailure(error);
            provider.logger.debug(
              mask(`AutoScalingGroup ${logicalId} signal wait failed: ${failure.detail}`)
            );
            throw wrapRefreshError(
              `the replaced instances' WaitOnResourceSignals signals: ${failure.summary}`,
              error instanceof Error ? error : undefined
            );
          }
        }
        return;
      }
      const signalFailure = await signals?.failure();
      if (signalFailure !== undefined) {
        await cancelIfActive(provider, logicalId, physicalId, refreshId, mask, true);
        throw wrapRefreshError(`instance refresh ${refreshId} stopped: ${signalFailure}`);
      }
      if (read.status !== undefined && !ACTIVE_STATUSES.has(read.status)) {
        const reason = describeAwsStatusReason({ message: read.reason }, '');
        if (reason.redacted) {
          provider.logger.debug(
            mask(
              `AutoScalingGroup ${logicalId} refresh ${refreshId} StatusReason: ${reason.detail}`
            )
          );
        }
        throw wrapRefreshError(
          `instance refresh ${refreshId} ended ${read.status}${reason.redacted ? `. ${reason.summary}` : ''}`
        );
      }
    }
  } catch (error) {
    if (isResourceDeadlineStop(error)) {
      await cancelIfActive(provider, logicalId, physicalId, refreshId, mask, true);
    }
    throw error;
  } finally {
    watch.dispose();
  }
  const cancel = await cancelIfActive(provider, logicalId, physicalId, refreshId, mask, false);
  const outcome =
    cancel === 'cancelled'
      ? 'and was cancelled'
      : cancel === 'not-running'
        ? 'and is no longer running'
        : 'and could not be confirmed cancelled (check aws autoscaling describe-instance-refreshes)';
  throw wrapRefreshError(
    `instance refresh ${refreshId} did not finish within ${capMs >= 120_000 ? `${Math.round(capMs / 60_000)} minutes` : `${Math.round(capMs / 1_000)} seconds`} ${outcome}. Raise the limit with --resource-timeout ${resourceType}=<duration>.`
  );
}

async function describeQuietly(
  provider: ASGProvider,
  physicalId: string,
  mask: MaskerFn
): Promise<Awaited<ReturnType<ASGProvider['describeGroup']>> | undefined> {
  try {
    return await provider.describeGroup(physicalId);
  } catch (error) {
    provider.logger.debug(
      mask(`DescribeAutoScalingGroups(${physicalId}) failed: ${describeAwsFailure(error).detail}`)
    );
    return undefined;
  }
}

async function readRefresh(
  provider: ASGProvider,
  physicalId: string,
  refreshId: string
): Promise<{ status: string | undefined; reason: string | undefined } | undefined> {
  try {
    const response = await provider.getClient().send(
      new DescribeInstanceRefreshesCommand({
        AutoScalingGroupName: physicalId,
        InstanceRefreshIds: [refreshId],
      })
    );
    const refresh = response.InstanceRefreshes?.[0];
    return { status: refresh?.Status, reason: refresh?.StatusReason };
  } catch {
    return undefined;
  }
}

/** DescribeInstanceRefreshes sorts newest first, and only the latest refresh can be running. */
export async function runningRefreshOf(
  provider: ASGProvider,
  physicalId: string
): Promise<string | undefined> {
  const active = await activeRefreshId(provider, physicalId);
  return typeof active === 'string' ? active : undefined;
}

const UNREADABLE = Symbol('unreadable');
async function activeRefreshId(
  provider: ASGProvider,
  physicalId: string
): Promise<string | undefined | typeof UNREADABLE> {
  try {
    const response = await provider
      .getClient()
      .send(
        new DescribeInstanceRefreshesCommand({ AutoScalingGroupName: physicalId, MaxRecords: 1 })
      );
    const latest = response.InstanceRefreshes?.[0];
    return latest?.Status !== undefined && ACTIVE_STATUSES.has(latest.Status)
      ? latest.InstanceRefreshId
      : undefined;
  } catch {
    return UNREADABLE;
  }
}

/**
 * CancelInstanceRefresh names no refresh, so cancel only while refreshId is the running one, or
 * another gets stopped.
 */
function cancelIfActive(
  ...args: Parameters<typeof cancelRefreshIfActive>
): ReturnType<typeof cancelRefreshIfActive> {
  return continueAfterDeadline(() => cancelRefreshIfActive(...args));
}

async function cancelRefreshIfActive(
  provider: ASGProvider,
  logicalId: string,
  physicalId: string,
  refreshId: string,
  mask: MaskerFn,
  warn: boolean
): Promise<'cancelled' | 'not-running' | 'unconfirmed'> {
  const active = await activeRefreshId(provider, physicalId);
  if (active === UNREADABLE) {
    if (warn) {
      provider.logger.warn(
        mask(
          `${logicalId}: could not read whether instance refresh ${refreshId} is still running, so it was not cancelled; check aws autoscaling describe-instance-refreshes.`
        )
      );
    }
    return 'unconfirmed';
  }
  if (active !== refreshId) return 'not-running';
  try {
    await provider
      .getClient()
      .send(new CancelInstanceRefreshCommand({ AutoScalingGroupName: physicalId }));
    return 'cancelled';
  } catch (error) {
    if (isNamed(error, 'ActiveInstanceRefreshNotFoundFault')) return 'not-running';
    provider.logger.warn(
      mask(
        `${logicalId}: could not cancel instance refresh ${refreshId}: ${describeAwsFailure(error).detail}`
      )
    );
    return 'unconfirmed';
  }
}

async function settleActiveRefresh(
  provider: ASGProvider,
  physicalId: string,
  logicalId: string
): Promise<void> {
  const watch = startInterruptWatch(
    `The cancelled instance refresh of AutoScalingGroup ${logicalId}`
  );
  try {
    for (let poll = 0; poll < 40; poll++) {
      try {
        const response = await provider.getClient().send(
          new DescribeInstanceRefreshesCommand({
            AutoScalingGroupName: physicalId,
            MaxRecords: 1,
          })
        );
        const status = response.InstanceRefreshes?.[0]?.Status;
        if (status === undefined || !ACTIVE_STATUSES.has(status)) return;
      } catch {
        // Unreadable: retry after the interval.
      }
      for (let slept = 0; slept < INSTANCE_REFRESH_POLL_MS; slept += 1_000) {
        if (watch.isInterrupted()) throw watch.onInterrupted();
        await provider.sleep(1_000);
      }
    }
  } finally {
    watch.dispose();
  }
}

function isNamed(error: unknown, name: string): boolean {
  return error instanceof Error && error.name === name;
}

/**
 * Waits even under --no-wait: returning early would delete the old group before the new one has
 * capacity.
 */
export async function waitForInService(
  provider: ASGProvider,
  groupName: string,
  logicalId: string,
  resourceType: string,
  mask: MaskerFn,
  startedAt: number
): Promise<void> {
  const capMs = refreshWaitCapMs(resourceType, Date.now() - startedAt);
  const maxPolls = Math.max(1, Math.ceil(capMs / INSTANCE_REFRESH_POLL_MS));
  const watch = startInterruptWatch(`The new instances of AutoScalingGroup ${logicalId}`);
  let last = '';
  try {
    for (let poll = 0; poll < maxPolls; poll++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      const group = await describeQuietly(provider, groupName, mask);
      if (group !== undefined) {
        const desired = group.DesiredCapacity ?? 0;
        const ready = (group.Instances ?? []).filter(
          (i) => i.LifecycleState === 'InService' && i.HealthStatus === 'Healthy'
        ).length;
        last = `${ready} of ${desired}`;
        if (ready >= desired) {
          provider.logger.info(
            mask(`${logicalId}: the new group has ${last} instances in service.`)
          );
          return;
        }
      }
      for (let slept = 0; slept < INSTANCE_REFRESH_POLL_MS; slept += 1_000) {
        if (watch.isInterrupted()) throw watch.onInterrupted();
        await provider.sleep(1_000);
      }
    }
  } finally {
    watch.dispose();
  }
  throw markNonRetryable(
    new ProvisioningError(
      mask(
        `the new instances of AutoScalingGroup ${logicalId} were not in service in time (${last || 'unread'}); the old group is kept, and the new group is deleted without waiting for it to go: let it finish before deploying again. Raise the limit with --resource-timeout ${resourceType}=<duration>.`
      ),
      resourceType,
      logicalId,
      groupName
    )
  );
}
