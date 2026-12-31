import { type DBCluster, type ModifyDBClusterCommandInput } from '@aws-sdk/client-rds';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { UpdateContext } from '../../../types/resource.js';
import { replayStaysOnNewMajor } from '../db-transition.js';
import { isModifyNotAvailableRefusal } from '../db-instance-modify-retry.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import {
  numberOrUndefined,
  instanceValueChanged,
  engineLifecycleSupportOf,
} from './instance-members.js';

/**
 * Multi-AZ gets 3306 as CloudFormation sends; RDS refuses it, deliberately failing the removal
 * rather than silently keeping the port.
 */
const CLUSTER_REMOVED_PORT: ReadonlyMap<string, number> = new Map([
  ['aurora-postgresql', 5432],
  ['aurora-mysql', 3306],
  ['mysql', 3306],
  ['postgres', 3306],
]);

export function isClusterBusyRefusal(error: unknown): boolean {
  if (isModifyNotAvailableRefusal(error)) return true;
  return (
    error instanceof Error &&
    error.name === 'InvalidDBClusterStateFault' &&
    /could not be modified\. Please try again/i.test(error.message)
  );
}

export interface ServerlessV2ScalingProps {
  MinCapacity?: number;
  MaxCapacity?: number;
  SecondsUntilAutoPause?: number;
}

const DEFAULT_SECONDS_UNTIL_AUTO_PAUSE = 300;

/**
 * RDS keeps an omitted SecondsUntilAutoPause, so a removal sends 300 while MinCapacity is 0; above
 * 0, RDS refuses the member.
 */
export function serverlessV2ScalingToSend(
  config: ServerlessV2ScalingProps,
  previous?: ServerlessV2ScalingProps
): {
  MinCapacity?: number | undefined;
  MaxCapacity?: number | undefined;
  SecondsUntilAutoPause?: number | undefined;
} {
  const declared = numberOrUndefined(config.SecondsUntilAutoPause);
  const removed =
    declared === undefined &&
    numberOrUndefined(previous?.SecondsUntilAutoPause) !== undefined &&
    numberOrUndefined(config.MinCapacity) === 0;
  const seconds = removed ? DEFAULT_SECONDS_UNTIL_AUTO_PAUSE : declared;
  return {
    MinCapacity: config.MinCapacity,
    MaxCapacity: config.MaxCapacity,
    ...(seconds !== undefined && { SecondsUntilAutoPause: seconds }),
  };
}

const CLUSTER_BACKFILL_STRING_MEMBERS = [
  'DBClusterParameterGroupName',
  'PreferredBackupWindow',
  'PreferredMaintenanceWindow',
  'StorageType',
] as const;

type ClusterBackfillMembers = Pick<
  ModifyDBClusterCommandInput,
  (typeof CLUSTER_BACKFILL_STRING_MEMBERS)[number] | 'CopyTagsToSnapshot'
>;

export function clusterCreateBackfillMembers(
  properties: Record<string, unknown>
): ClusterBackfillMembers {
  const members: ClusterBackfillMembers = {};
  for (const key of CLUSTER_BACKFILL_STRING_MEMBERS) {
    if (properties[key] != null) members[key] = properties[key] as string;
  }
  if (properties['CopyTagsToSnapshot'] != null) {
    members.CopyTagsToSnapshot = properties['CopyTagsToSnapshot'] as boolean;
  }
  return members;
}

/** Send only changed members; a removal sends nothing, as CloudFormation does. */
export function clusterModifyBackfillMembers(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): ClusterBackfillMembers {
  const changed = (key: string): boolean =>
    instanceValueChanged(properties, previousProperties, key, context);
  const members: ClusterBackfillMembers = {};
  for (const key of CLUSTER_BACKFILL_STRING_MEMBERS) {
    if (changed(key)) members[key] = properties[key] as string;
  }
  if (replayStaysOnNewMajor(properties, previousProperties, context)) {
    delete members.DBClusterParameterGroupName;
  }
  if (changed('CopyTagsToSnapshot')) {
    members.CopyTagsToSnapshot = properties['CopyTagsToSnapshot'] as boolean;
  }
  return members;
}

type ClusterMultiAzMembers = Pick<
  ModifyDBClusterCommandInput,
  'DBClusterInstanceClass' | 'AllocatedStorage' | 'Iops'
>;

export function clusterSizeValue(value: unknown): number | undefined | 'malformed' {
  return retentionPeriodValue(value);
}

export function malformedInstanceClass(value: unknown): boolean {
  return value != null && typeof value !== 'string';
}

export const usableInstanceClass = (value: unknown): boolean => typeof value === 'string';

export const usableClusterSize = (value: unknown): boolean =>
  typeof clusterSizeValue(value) === 'number';

export function clusterCreateMultiAzMembers(
  properties: Record<string, unknown>
): ClusterMultiAzMembers {
  const members: ClusterMultiAzMembers = {};
  const instanceClass = properties['DBClusterInstanceClass'];
  if (typeof instanceClass === 'string') members.DBClusterInstanceClass = instanceClass;
  const allocated = clusterSizeValue(properties['AllocatedStorage']);
  if (typeof allocated === 'number') members.AllocatedStorage = allocated;
  const iops = clusterSizeValue(properties['Iops']);
  if (typeof iops === 'number') members.Iops = iops;
  return members;
}

/**
 * RDS never got the size of an update it refused, so a revert takes the size the cluster has: it
 * must neither record the attempted one nor grow the cluster to it.
 */
export async function withHeldStorage(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined,
  readLive: () => Promise<number | undefined>
): Promise<Record<string, unknown>> {
  if (context?.replayingState !== true || context.previousIsAttempted === undefined) {
    return previousProperties;
  }
  const desired = clusterSizeValue(properties['AllocatedStorage']);
  const attempted = clusterSizeValue(previousProperties['AllocatedStorage']);
  if (typeof attempted !== 'number' || desired === attempted) return previousProperties;
  return { ...previousProperties, AllocatedStorage: (await readLive()) ?? desired };
}

/**
 * AllocatedStorage and Iops are sent together on any storage change; a replay or drift revert
 * never shrinks storage.
 */
export function clusterModifyMultiAzMembers(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined,
  onShrinkSkipped: (desired: number, previous: number) => void = () => {}
): ClusterMultiAzMembers {
  const changed = (key: string): boolean =>
    instanceValueChanged(properties, previousProperties, key, context);
  const members: ClusterMultiAzMembers = {};
  const instanceClass = properties['DBClusterInstanceClass'];
  if (typeof instanceClass === 'string' && changed('DBClusterInstanceClass')) {
    members.DBClusterInstanceClass = instanceClass;
  }
  const allocated = clusterSizeValue(properties['AllocatedStorage']);
  const previousAllocated = clusterSizeValue(previousProperties['AllocatedStorage']);
  const stateBorne = context?.replayingState === true || context?.desiredFromAwsReadback === true;
  const shrinkSkipped =
    stateBorne &&
    changed('AllocatedStorage') &&
    typeof allocated === 'number' &&
    typeof previousAllocated === 'number' &&
    allocated < previousAllocated;
  if (shrinkSkipped) onShrinkSkipped(allocated, previousAllocated);
  if (
    (changed('AllocatedStorage') && !shrinkSkipped) ||
    changed('Iops') ||
    changed('StorageType')
  ) {
    if (shrinkSkipped) members.AllocatedStorage = previousAllocated as number;
    else if (typeof allocated === 'number') members.AllocatedStorage = allocated;
    const iops = clusterSizeValue(properties['Iops']);
    if (typeof iops === 'number') members.Iops = iops;
  }
  return members;
}

/**
 * RDS can hold `storage-optimization` for hours while serving, so it counts as settled unless
 * --full-wait.
 */
export function multiAzSettledStatuses(fullWait: boolean): ReadonlySet<string> {
  return new Set(fullWait ? ['available'] : ['available', 'storage-optimization']);
}

export function multiAzMembersApplied(
  cluster: DBCluster,
  sent: ClusterMultiAzMembers,
  fullWait = false
): boolean {
  return multiAzReadState(cluster, sent, fullWait) === 'applied';
}

type MultiAzReadState = 'applied' | 'pending' | 'iops-unconfirmed';

function multiAzReadState(
  cluster: DBCluster,
  sent: ClusterMultiAzMembers,
  fullWait: boolean
): MultiAzReadState {
  if (
    sent.DBClusterInstanceClass === undefined &&
    sent.AllocatedStorage === undefined &&
    sent.Iops === undefined
  ) {
    return 'applied';
  }
  if (!multiAzSettledStatuses(fullWait).has(cluster.Status ?? '')) return 'pending';
  if (
    sent.DBClusterInstanceClass !== undefined &&
    cluster.DBClusterInstanceClass !== sent.DBClusterInstanceClass
  ) {
    return 'pending';
  }
  if (sent.AllocatedStorage === undefined && sent.Iops === undefined) return 'applied';
  if (sent.AllocatedStorage !== undefined && cluster.AllocatedStorage !== sent.AllocatedStorage) {
    return 'pending';
  }
  const pending = cluster.PendingModifiedValues;
  if (
    pending?.AllocatedStorage !== undefined ||
    pending?.Iops !== undefined ||
    pending?.StorageType !== undefined
  ) {
    return 'pending';
  }
  if (sent.Iops === undefined || cluster.Iops === sent.Iops) return 'applied';
  const provisionedIops = ['io1', 'io2'].includes(cluster.StorageType?.toLowerCase() ?? '');
  return provisionedIops ? 'pending' : 'iops-unconfirmed';
}

export const MULTI_AZ_IOPS_CONFIRM_READS = 3;

/**
 * Off io1/io2, RDS may report a different IOPS than sent, so accept it only after consecutive
 * settled reads.
 */
export function multiAzAppliedProbe(
  sent: ClusterMultiAzMembers,
  fullWait: boolean
): (cluster: DBCluster) => boolean {
  let unconfirmedReads = 0;
  return (cluster) => {
    const state = multiAzReadState(cluster, sent, fullWait);
    if (state !== 'iops-unconfirmed') {
      unconfirmedReads = 0;
      return state === 'applied';
    }
    unconfirmedReads += 1;
    return unconfirmedReads >= MULTI_AZ_IOPS_CONFIRM_READS;
  };
}

type ClusterScalarMembers = Pick<
  ModifyDBClusterCommandInput,
  | 'AutoMinorVersionUpgrade'
  | 'NetworkType'
  | 'EnablePerformanceInsights'
  | 'PerformanceInsightsKMSKeyId'
  | 'PerformanceInsightsRetentionPeriod'
  | 'DatabaseInsightsMode'
  | 'EngineLifecycleSupport'
  | 'MasterUserAuthenticationType'
  | 'BacktrackWindow'
  | 'EnableLocalWriteForwarding'
  | 'EnableGlobalWriteForwarding'
>;

const CLUSTER_PERFORMANCE_INSIGHTS_MEMBERS = [
  ['PerformanceInsightsEnabled', 'EnablePerformanceInsights'],
  ['PerformanceInsightsKmsKeyId', 'PerformanceInsightsKMSKeyId'],
  ['PerformanceInsightsRetentionPeriod', 'PerformanceInsightsRetentionPeriod'],
] as const;

function clusterPerformanceInsightsMembers(
  properties: Record<string, unknown>
): ClusterScalarMembers {
  const members: ClusterScalarMembers = {};
  if (properties['PerformanceInsightsEnabled'] != null) {
    members.EnablePerformanceInsights = properties['PerformanceInsightsEnabled'] as boolean;
  }
  if (properties['PerformanceInsightsKmsKeyId'] != null) {
    members.PerformanceInsightsKMSKeyId = properties['PerformanceInsightsKmsKeyId'] as string;
  }
  const retention = retentionPeriodValue(properties['PerformanceInsightsRetentionPeriod']);
  if (typeof retention === 'number') members.PerformanceInsightsRetentionPeriod = retention;
  return members;
}

export function clusterCreateScalarMembers(
  properties: Record<string, unknown>
): ClusterScalarMembers {
  return {
    ...(properties['AutoMinorVersionUpgrade'] != null && {
      AutoMinorVersionUpgrade: properties['AutoMinorVersionUpgrade'] as boolean,
    }),
    ...(properties['NetworkType'] != null && {
      NetworkType: properties['NetworkType'] as string,
    }),
    ...clusterPerformanceInsightsMembers(properties),
    ...(properties['DatabaseInsightsMode'] != null && {
      DatabaseInsightsMode: properties[
        'DatabaseInsightsMode'
      ] as ClusterScalarMembers['DatabaseInsightsMode'],
    }),
    ...(engineLifecycleSupportOf(properties) !== undefined && {
      EngineLifecycleSupport: engineLifecycleSupportOf(properties),
    }),
    ...(properties['MasterUserAuthenticationType'] != null && {
      MasterUserAuthenticationType: properties[
        'MasterUserAuthenticationType'
      ] as ClusterScalarMembers['MasterUserAuthenticationType'],
    }),
    ...(typeof backtrackWindowValue(properties['BacktrackWindow']) === 'number' && {
      BacktrackWindow: backtrackWindowValue(properties['BacktrackWindow']) as number,
    }),
    ...(typeof localWriteForwardingFlag(properties['EnableLocalWriteForwarding']) === 'boolean' && {
      EnableLocalWriteForwarding: localWriteForwardingFlag(
        properties['EnableLocalWriteForwarding']
      ) as boolean,
    }),
    ...(typeof globalWriteForwardingFlag(properties['EnableGlobalWriteForwarding']) ===
      'boolean' && {
      EnableGlobalWriteForwarding: globalWriteForwardingFlag(
        properties['EnableGlobalWriteForwarding']
      ) as boolean,
    }),
  };
}

/**
 * Any Performance Insights or DatabaseInsightsMode change sends the declared trio; removals send
 * nothing.
 */
export function clusterModifyScalarMembers(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): ClusterScalarMembers {
  const changed = (key: string): boolean =>
    instanceValueChanged(properties, previousProperties, key, context);
  const members: ClusterScalarMembers = {};
  if (changed('AutoMinorVersionUpgrade')) {
    members.AutoMinorVersionUpgrade = properties['AutoMinorVersionUpgrade'] as boolean;
  }
  if (changed('NetworkType')) members.NetworkType = properties['NetworkType'] as string;
  const insightsModeChanged = changed('DatabaseInsightsMode');
  if (insightsModeChanged || CLUSTER_PERFORMANCE_INSIGHTS_MEMBERS.some(([key]) => changed(key))) {
    Object.assign(members, clusterPerformanceInsightsMembers(properties));
  }
  if (insightsModeChanged) {
    members.DatabaseInsightsMode = properties[
      'DatabaseInsightsMode'
    ] as ClusterScalarMembers['DatabaseInsightsMode'];
  }
  const backtrackWindow = backtrackWindowValue(properties['BacktrackWindow']);
  if (typeof backtrackWindow === 'number' && changed('BacktrackWindow')) {
    members.BacktrackWindow = backtrackWindow;
  }
  const localWriteForwarding = localWriteForwardingToSend(properties, previousProperties, context);
  if (typeof localWriteForwarding === 'boolean') {
    members.EnableLocalWriteForwarding = localWriteForwarding;
  }
  const globalWriteForwarding = globalWriteForwardingFlag(
    properties['EnableGlobalWriteForwarding']
  );
  if (typeof globalWriteForwarding === 'boolean' && changed('EnableGlobalWriteForwarding')) {
    members.EnableGlobalWriteForwarding = globalWriteForwarding;
  }
  return members;
}

export function backtrackWindowValue(value: unknown): number | undefined | 'malformed' {
  return retentionPeriodValue(value);
}

export function localWriteForwardingFlag(value: unknown): boolean | undefined | 'malformed' {
  return httpEndpointFlag(value);
}

/**
 * A removed `true` sends `false` (RDS keeps forwarding on); a drift revert enables it only if the
 * template declared it.
 */
export function localWriteForwardingToSend(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): boolean | 'withheld' | undefined {
  const desired = localWriteForwardingFlag(properties['EnableLocalWriteForwarding']);
  const previousFlag = localWriteForwardingFlag(previousProperties['EnableLocalWriteForwarding']);
  const previous = typeof previousFlag === 'boolean' ? previousFlag : undefined;
  if (desired === undefined) return previous === true ? false : undefined;
  if (desired === 'malformed') return undefined;
  if (previous === undefined && desired === false) return undefined;
  if (
    !instanceValueChanged(properties, previousProperties, 'EnableLocalWriteForwarding', context)
  ) {
    return undefined;
  }
  return desired &&
    context?.desiredFromAwsReadback === true &&
    context.declaredTrueProperties?.has('EnableLocalWriteForwarding') !== true
    ? 'withheld'
    : desired;
}

/** Match the status to the value sent, so a read before the change starts does not end the wait. */
export function localWriteForwardingApplied(cluster: DBCluster, enabled: boolean): boolean {
  const status = cluster.LocalWriteForwardingStatus;
  if (status === undefined) return true;
  if (status === 'enabling' || status === 'disabling') return false;
  return (status === 'requested' || status === 'enabled') === enabled;
}

export function globalWriteForwardingFlag(value: unknown): boolean | undefined | 'malformed' {
  return httpEndpointFlag(value);
}

/**
 * Deliberately not matched against the value sent: an unreported request would hang a deploy that
 * CloudFormation completes.
 */
export function globalWriteForwardingApplied(cluster: DBCluster): boolean {
  if (cluster.GlobalWriteForwardingRequested !== true) return true;
  const status = cluster.GlobalWriteForwardingStatus;
  return status !== 'enabling' && status !== 'disabling';
}

export function httpEndpointFlag(value: unknown): boolean | undefined | 'malformed' {
  if (value == null) return undefined;
  return coerceCfnBoolean(value) ?? 'malformed';
}

export const CLUSTER_BOOLEAN_SCALARS = [
  'AutoMinorVersionUpgrade',
  'PerformanceInsightsEnabled',
  'EnableHttpEndpoint',
  'EnableLocalWriteForwarding',
  'EnableGlobalWriteForwarding',
  'EnableVPCNetworking',
  'EnableInternetAccessGateway',
] as const;

export function retentionPeriodValue(value: unknown): number | undefined | 'malformed' {
  if (value == null) return undefined;
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim())
        ? Number(value)
        : NaN;
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 'malformed';
}

/**
 * ModifyDBCluster's EnableHttpEndpoint works only on Serverless v1, so use
 * Enable/DisableHttpEndpoint; a removed `true` disables.
 */
export function clusterHttpEndpointAction(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  physicalId: string,
  context: UpdateContext | undefined
): 'enable' | 'disable' | 'skip' | 'withheld' | undefined {
  const desired = httpEndpointFlag(properties['EnableHttpEndpoint']);
  if (desired === 'malformed') {
    if (context?.replayingState === true || context?.desiredFromAwsReadback === true) {
      return 'skip';
    }
    throw markNonRetryable(
      new ProvisioningError(
        `${resourceType} ${logicalId}: EnableHttpEndpoint must be true or false`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  const engine = properties['Engine'];
  if (typeof engine !== 'string') return undefined;
  if (!['aurora-mysql', 'aurora-postgresql'].includes(engine.toLowerCase())) return undefined;
  const recorded = httpEndpointFlag(previousProperties['EnableHttpEndpoint']);
  const previous = recorded === 'malformed' ? undefined : recorded;
  if (desired === previous) return undefined;
  if (desired !== true) return 'disable';
  // A drift revert's readback can hold `true` the template never declared, so enable only when
  // declared.
  return context?.desiredFromAwsReadback === true &&
    context.declaredTrueProperties?.has('EnableHttpEndpoint') !== true
    ? 'withheld'
    : 'enable';
}

export function withPreviousValues(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  skipped: ReadonlyArray<readonly [key: string, usable: (value: unknown) => boolean]>
): Record<string, unknown> {
  const out = { ...properties };
  for (const [key, usable] of skipped) {
    delete out[key];
    const previous = previousProperties[key];
    if (previous != null && usable(previous)) out[key] = previous;
  }
  return out;
}

export const usableHttpEndpoint = (value: unknown): boolean =>
  typeof httpEndpointFlag(value) === 'boolean';

export const usableRetentionPeriod = (value: unknown): boolean =>
  typeof retentionPeriodValue(value) === 'number';

export const usableBacktrackWindow = (value: unknown): boolean =>
  typeof backtrackWindowValue(value) === 'number';

export const usableLocalWriteForwarding = (value: unknown): boolean =>
  typeof localWriteForwardingFlag(value) === 'boolean';

export const usableGlobalWriteForwarding = (value: unknown): boolean =>
  typeof globalWriteForwardingFlag(value) === 'boolean';

export const usableAvailabilityZones = (value: unknown): boolean =>
  value == null ||
  (Array.isArray(value) && value.every((zone) => typeof zone === 'string' && zone.trim() !== ''));

/** A rollback replay never counts: RDS refuses an engine downgrade. */
export function clusterEngineVersionChanged(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): boolean {
  if (context?.replayingState === true) return false;
  return instanceValueChanged(properties, previousProperties, 'EngineVersion', context);
}

/**
 * RDS refuses DBInstanceParameterGroupName except on a major version upgrade, so send it only with
 * an EngineVersion change.
 */
export function clusterInstanceParameterGroupToSend(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  engineVersionChanged: boolean,
  context: UpdateContext | undefined
): string | undefined {
  const desired = properties['DBInstanceParameterGroupName'];
  if (!engineVersionChanged || typeof desired !== 'string') return undefined;
  return instanceValueChanged(
    properties,
    previousProperties,
    'DBInstanceParameterGroupName',
    context
  )
    ? desired
    : undefined;
}

export const SECURITY_GROUP_CHANGE_MEMBER_STATUSES: ReadonlySet<string> = new Set(['modifying']);

export const PORT_CHANGE_MEMBER_STATUSES: ReadonlySet<string> = new Set(['modifying', 'rebooting']);

export function clusterPortToSend(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): number | undefined {
  if (properties['Port'] != null) return Number(properties['Port']);
  if (previousProperties['Port'] == null) return undefined;
  const engine = properties['Engine'] ?? previousProperties['Engine'];
  const reset =
    typeof engine === 'string' ? CLUSTER_REMOVED_PORT.get(engine.toLowerCase()) : undefined;
  return reset === Number(previousProperties['Port']) ? undefined : reset;
}
