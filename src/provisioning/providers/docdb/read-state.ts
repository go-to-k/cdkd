import type { DocDBProvider } from '../docdb-provider.js';
import { isUsableAttemptedName } from '../../../state/unsettled-properties.js';
import type { ReadCurrentStateContext, ResourceNotFound } from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import {
  attachDocDBTags,
  docdbServerlessScaling,
  docdbStringList,
  holdsDocDBPendingValue,
  isDocDBNotFoundError,
} from '../docdb-shared.js';
import { isProceedDbStatus } from '../deletion-protection-compensation.js';
import { DOCDB_DEFAULT_STORAGE_TYPE } from './shared.js';
import { dropsManagedPassword, overlayOwnPendingValues } from '../db-transition.js';
import { rethrowIfThrottled } from '../../../deployment/guard-read-retry.js';
import {
  canonicalizeDocDBClusterPair,
  readDocDBGlobalClusterOf,
  undeclaredDocDBClusterKeys,
} from './cluster-drift.js';

export function getDriftUnknownPaths(
  this: DocDBProvider,
  resourceType: string,
  properties?: Record<string, unknown>
): string[] {
  if (resourceType === 'AWS::DocDB::DBCluster') {
    return [
      'MasterUserPassword',
      'RestoreToTime',
      'RestoreType',
      'RotateMasterUserPassword',
      'SnapshotIdentifier',
      'SourceDBClusterIdentifier',
      'UseLatestRestorableTime',
      ...undeclaredDocDBClusterKeys(properties),
    ];
  }
  if (resourceType === 'AWS::DocDB::DBInstance') return ['CertificateRotationRestart'];
  return [];
}

export function getDriftUnorderedPaths(this: DocDBProvider, resourceType: string): string[] {
  return resourceType === 'AWS::DocDB::DBCluster'
    ? ['EnableCloudwatchLogsExports', 'AvailabilityZones']
    : [];
}

export async function canonicalizeDriftPair(
  this: DocDBProvider,
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties?: Record<string, unknown>
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  if (resourceType !== 'AWS::DocDB::DBCluster') return { baseline, aws };
  return canonicalizeDocDBClusterPair.call(this, baseline, aws, properties);
}

export function canonicalizeDriftProperties(
  this: DocDBProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::DocDB::DBCluster') return properties;
  const out = { ...properties };
  const logs = out['EnableCloudwatchLogsExports'];
  if (Array.isArray(logs) && docdbStringList(logs) !== undefined) {
    out['EnableCloudwatchLogsExports'] = [...new Set(logs as string[])];
  }
  const scaling = docdbServerlessScaling(out['ServerlessV2ScalingConfiguration']);
  if (scaling != null) out['ServerlessV2ScalingConfiguration'] = scaling;
  return out;
}

export function canonicalizeUnsettledProperties(
  this: DocDBProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  return this.canonicalizeDriftProperties(resourceType, properties);
}

export async function readUnsettled(
  this: DocDBProvider,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  names: ReadonlySet<string>,
  recordedProperties?: Record<string, unknown>,
  desiredProperties?: Record<string, unknown>,
  attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const live = await this.readCurrentState(physicalId, logicalId, resourceType);
  if (resourceType !== 'AWS::DocDB::DBCluster') return live;
  if (live === undefined || live === RESOURCE_NOT_FOUND) return live;
  if (!names.has('EnableCloudwatchLogsExports')) return live;
  const key = 'EnableCloudwatchLogsExports';
  const named = new Set([
    ...(docdbStringList(recordedProperties?.[key]) ?? []),
    ...(docdbStringList(desiredProperties?.[key]) ?? []),
    ...[...(attemptedItems?.get(key) ?? [])].filter(isUsableAttemptedName),
  ]);
  return { ...live, [key]: ((live[key] ?? []) as string[]).filter((type) => named.has(type)) };
}

/**
 * A failed read keeps every name; after a successful update (`desiredProperties` set) report
 * nothing.
 */
export async function unsettledInTransition(
  this: DocDBProvider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  names: ReadonlySet<string>,
  _recordedProperties?: Record<string, unknown>,
  desiredProperties?: Record<string, unknown>
): Promise<ReadonlySet<string>> {
  if (desiredProperties !== undefined) return new Set();
  const unmoving = (status: string | undefined): boolean =>
    isProceedDbStatus(status) || status === 'backing-up';
  try {
    if (resourceType === 'AWS::DocDB::DBCluster') {
      const cluster = await this.describeDBCluster(physicalId);
      return unmoving(cluster?.Status) ? new Set() : names;
    }
    if (resourceType === 'AWS::DocDB::DBInstance') {
      const instance = await this.describeDBInstance(physicalId);
      const settled =
        unmoving(instance?.DBInstanceStatus) &&
        !holdsDocDBPendingValue(instance?.PendingModifiedValues);
      return settled ? new Set() : names;
    }
    return new Set();
  } catch (error) {
    rethrowIfThrottled(error);
    return names;
  }
}

/** Never surface the password or the secret's ARN. */
export async function readCurrentState(
  this: DocDBProvider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  switch (resourceType) {
    case 'AWS::DocDB::DBInstance':
      return this.readCurrentStateDBInstance(physicalId, properties, context);
    case 'AWS::DocDB::DBCluster':
      return this.readCurrentStateDBCluster(physicalId, properties, context);
    default:
      return undefined;
  }
}

const DB_INSTANCE_READBACK_KEYS = [
  'AutoMinorVersionUpgrade',
  'AvailabilityZone',
  'CACertificateIdentifier',
  'DBClusterIdentifier',
  'DBInstanceClass',
  'DBInstanceIdentifier',
  'EnablePerformanceInsights',
  'PreferredMaintenanceWindow',
  'Tags',
] as const;
const DB_CLUSTER_READBACK_KEYS = [
  'BackupRetentionPeriod',
  'CopyTagsToSnapshot',
  'DBClusterIdentifier',
  'DBClusterParameterGroupName',
  'DBSubnetGroupName',
  'DeletionProtection',
  'EnableCloudwatchLogsExports',
  'EngineVersion',
  'KmsKeyId',
  'MasterUsername',
  'NetworkType',
  'Port',
  'PreferredBackupWindow',
  'PreferredMaintenanceWindow',
  'ServerlessV2ScalingConfiguration',
  'StorageEncrypted',
  'StorageType',
  'Tags',
  'VpcSecurityGroupIds',
] as const;

export function getDriftReadbackKeys(this: DocDBProvider, resourceType: string): string[] {
  if (resourceType === 'AWS::DocDB::DBInstance') return [...DB_INSTANCE_READBACK_KEYS];
  if (resourceType === 'AWS::DocDB::DBCluster') return [...DB_CLUSTER_READBACK_KEYS];
  return [];
}

export async function readCurrentStateDBInstance(
  this: DocDBProvider,
  physicalId: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let inst;
  try {
    inst = await this.describeDBInstance(physicalId);
  } catch (err) {
    if ((err as { name?: unknown } | null)?.name === 'DBInstanceNotFoundFault')
      return RESOURCE_NOT_FOUND;
    if (isDocDBNotFoundError(err, 'DBInstanceNotFoundFault')) return undefined;
    throw err;
  }
  if (!inst) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {};
  if (inst.DBInstanceIdentifier !== undefined) {
    result['DBInstanceIdentifier'] = inst.DBInstanceIdentifier;
  }
  if (inst.DBInstanceClass !== undefined) result['DBInstanceClass'] = inst.DBInstanceClass;
  if (inst.DBClusterIdentifier !== undefined) {
    result['DBClusterIdentifier'] = inst.DBClusterIdentifier;
  }
  if (inst.AvailabilityZone !== undefined) result['AvailabilityZone'] = inst.AvailabilityZone;
  if (inst.PreferredMaintenanceWindow !== undefined) {
    result['PreferredMaintenanceWindow'] = inst.PreferredMaintenanceWindow;
  }
  if (inst.AutoMinorVersionUpgrade !== undefined) {
    result['AutoMinorVersionUpgrade'] = inst.AutoMinorVersionUpgrade;
  }
  if (inst.CACertificateIdentifier !== undefined) {
    result['CACertificateIdentifier'] = inst.CACertificateIdentifier;
  }
  result['EnablePerformanceInsights'] = inst.PerformanceInsightsEnabled ?? false;
  if (inst.DBInstanceArn)
    await attachDocDBTags(this.getClient(), this.logger, result, inst.DBInstanceArn);
  overlayOwnPendingValues(result, inst.PendingModifiedValues, properties, context);
  return result;
}

export async function readCurrentStateDBCluster(
  this: DocDBProvider,
  physicalId: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let cluster;
  try {
    cluster = await this.describeDBCluster(physicalId);
  } catch (err) {
    if ((err as { name?: unknown } | null)?.name === 'DBClusterNotFoundFault')
      return RESOURCE_NOT_FOUND;
    if (isDocDBNotFoundError(err, 'DBClusterNotFoundFault')) return undefined;
    throw err;
  }
  if (!cluster) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {};
  if (cluster.DBClusterIdentifier !== undefined) {
    result['DBClusterIdentifier'] = cluster.DBClusterIdentifier;
  }
  if (cluster.EngineVersion !== undefined) result['EngineVersion'] = cluster.EngineVersion;
  if (cluster.MasterUsername !== undefined) result['MasterUsername'] = cluster.MasterUsername;
  if (cluster.Port !== undefined) result['Port'] = cluster.Port;
  result['VpcSecurityGroupIds'] = (cluster.VpcSecurityGroups ?? [])
    .map((sg) => sg.VpcSecurityGroupId)
    .filter((id): id is string => !!id);
  if (cluster.DBSubnetGroup !== undefined) result['DBSubnetGroupName'] = cluster.DBSubnetGroup;
  if (cluster.StorageEncrypted !== undefined) {
    result['StorageEncrypted'] = cluster.StorageEncrypted;
  }
  if (cluster.KmsKeyId !== undefined) result['KmsKeyId'] = cluster.KmsKeyId;
  if (cluster.BackupRetentionPeriod !== undefined) {
    result['BackupRetentionPeriod'] = cluster.BackupRetentionPeriod;
  }
  if (cluster.PreferredBackupWindow !== undefined) {
    result['PreferredBackupWindow'] = cluster.PreferredBackupWindow;
  }
  if (cluster.PreferredMaintenanceWindow !== undefined) {
    result['PreferredMaintenanceWindow'] = cluster.PreferredMaintenanceWindow;
  }
  if (cluster.DBClusterParameterGroup !== undefined) {
    result['DBClusterParameterGroupName'] = cluster.DBClusterParameterGroup;
  }
  if (cluster.DeletionProtection !== undefined) {
    result['DeletionProtection'] = cluster.DeletionProtection;
  }
  // Absent on the wire means the default for CopyTagsToSnapshot, ManageMasterUserPassword and
  // StorageType.
  result['CopyTagsToSnapshot'] = cluster.CopyTagsToSnapshot ?? false;
  const managedSecret = dropsManagedPassword(properties, context)
    ? undefined
    : cluster.MasterUserSecret;
  result['ManageMasterUserPassword'] = managedSecret !== undefined;
  result['StorageType'] = cluster.StorageType ?? DOCDB_DEFAULT_STORAGE_TYPE;
  result['EnableCloudwatchLogsExports'] = cluster.EnabledCloudwatchLogsExports ?? [];
  if (cluster.NetworkType !== undefined) result['NetworkType'] = cluster.NetworkType;
  const { MinCapacity: min, MaxCapacity: max } = cluster.ServerlessV2ScalingConfiguration ?? {};
  if (min !== undefined && max !== undefined) {
    result['ServerlessV2ScalingConfiguration'] = { MinCapacity: min, MaxCapacity: max };
  }
  if (cluster.AvailabilityZones !== undefined && cluster.AvailabilityZones.length > 0) {
    result['AvailabilityZones'] = [...cluster.AvailabilityZones];
  }
  if (managedSecret?.KmsKeyId !== undefined) {
    result['MasterUserSecretKmsKeyId'] = managedSecret.KmsKeyId;
  }
  if (
    cluster.DBClusterArn &&
    properties !== undefined &&
    !undeclaredDocDBClusterKeys(properties).includes('GlobalClusterIdentifier')
  ) {
    const globalId = await readDocDBGlobalClusterOf.call(this, cluster.DBClusterArn);
    if (globalId !== undefined && globalId !== '') result['GlobalClusterIdentifier'] = globalId;
  }
  if (cluster.DBClusterArn)
    await attachDocDBTags(this.getClient(), this.logger, result, cluster.DBClusterArn);
  return result;
}
