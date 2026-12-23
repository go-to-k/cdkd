import { canonicalAssociatedRoles } from '../db-associated-roles.js';
import type { RDSProvider } from '../rds-provider.js';
import { REPLICA_SOURCE_KEYS, sameReplicaSource } from './read-replica.js';
import { POINT_IN_TIME_KEYS, declaresPointInTimeRestore } from './instance-pitr.js';
import {
  canonicalAdditionalStorageVolumes,
  withDeclaredVolumeMembers,
} from './additional-storage-volumes.js';
import {
  type ServerlessV2ScalingProps,
  CLUSTER_BOOLEAN_SCALARS,
  retentionPeriodValue,
} from './cluster-members.js';
import { type ClusterRestore, readClusterRestore, unusedRestoreKeys } from './cluster-restore.js';
import { withDeclaredMasterSecretKey, withDeclaredReplicationKey } from './replication-kms-key.js';
import { coerceCfnBoolean } from '../../config-shape.js';

export function getDriftUnorderedPaths(this: RDSProvider, resourceType: string): string[] {
  if (resourceType === 'AWS::RDS::DBInstance') {
    return [
      'EnableCloudwatchLogsExports',
      'AssociatedRoles',
      'ProcessorFeatures',
      'AdditionalStorageVolumes',
    ];
  }
  return resourceType === 'AWS::RDS::DBCluster'
    ? ['EnableCloudwatchLogsExports', 'AssociatedRoles', 'AvailabilityZones']
    : [];
}

/** RDS returns SecondsUntilAutoPause even when undeclared, so compare it only where declared. */
export function getDriftUnknownPaths(
  this: RDSProvider,
  resourceType: string,
  properties?: Record<string, unknown>
): string[] {
  if (resourceType === 'AWS::RDS::DBInstance') {
    const instanceUnknown = [
      'AllowMajorVersionUpgrade',
      'CertificateRotationRestart',
      'SourceRegion',
      'UseDefaultProcessorFeatures',
      'MasterUserPassword',
      'MasterUserAuthenticationType',
      'DBSnapshotIdentifier',
      'DBClusterSnapshotIdentifier',
      ...POINT_IN_TIME_KEYS,
      ...(declaresPointInTimeRestore(properties)
        ? ['SourceDBInstanceIdentifier', 'SourceDBClusterIdentifier']
        : []),
    ];
    // RDS defaults replication retention to BackupRetentionPeriod, so compare it only where
    // declared.
    const retention = properties?.['AutomaticBackupReplicationRetentionPeriod'];
    // Compare ProcessorFeatures only when a non-empty list is declared; with no bag the live list
    // is not narrowed, so a partial list would never settle.
    const declared = properties?.['ProcessorFeatures'];
    const volumes = properties?.['AdditionalStorageVolumes'];
    return [
      ...(volumes == null || (Array.isArray(volumes) && volumes.length === 0)
        ? ['AdditionalStorageVolumes']
        : []),
      ...instanceUnknown,
      ...(declared == null || (Array.isArray(declared) && declared.length === 0)
        ? ['ProcessorFeatures']
        : []),
      ...(retention == null || retention === ''
        ? ['AutomaticBackupReplicationRetentionPeriod']
        : []),
      ...DECLARED_ONLY_INSTANCE_KEYS.filter((key) => !declares(properties, key)),
    ];
  }
  if (resourceType !== 'AWS::RDS::DBCluster') return [];
  const neverRead = [
    'MasterUserAuthenticationType',
    'MasterUserPassword',
    'DBInstanceParameterGroupName',
    'WithExpressConfiguration',
    'SourceDBClusterIdentifier',
    'SourceDbClusterResourceId',
    'SnapshotIdentifier',
    'RestoreToTime',
    'RestoreType',
    'UseLatestRestorableTime',
    'SourceRegion',
  ];
  if (properties === undefined || Object.keys(properties).length === 0) {
    return [...neverRead, ...DECLARED_ONLY_CLUSTER_KEYS];
  }
  const scaling = properties?.['ServerlessV2ScalingConfiguration'] as
    | ServerlessV2ScalingProps
    | undefined;
  return [
    ...neverRead,
    ...undeclaredClusterKeys(properties),
    ...(scaling?.SecondsUntilAutoPause === undefined
      ? ['ServerlessV2ScalingConfiguration.SecondsUntilAutoPause']
      : []),
  ];
}

/** RDS or another writer fills these unasked, so compare them only where declared. */
const DECLARED_ONLY_CLUSTER_KEYS = [
  'EngineMode',
  'AvailabilityZones',
  'GlobalClusterIdentifier',
  'ReplicationSourceIdentifier',
  'EnableGlobalWriteForwarding',
  'ClusterScalabilityType',
  'ManageMasterUserPassword',
  'EnableVPCNetworking',
  'EnableInternetAccessGateway',
] as const;

const DECLARED_ONLY_INSTANCE_KEYS = [
  'AutomaticBackupReplicationKmsKeyId',
  'ManageMasterUserPassword',
] as const;

function declares(properties: Record<string, unknown> | undefined, key: string): boolean {
  const value = properties?.[key];
  return value != null && value !== '';
}

function undeclaredClusterKeys(properties: Record<string, unknown>): string[] {
  const out = DECLARED_ONLY_CLUSTER_KEYS.filter((key) => {
    const value = properties[key];
    return value == null || value === '' || (Array.isArray(value) && value.length === 0);
  }) as string[];
  let restore: ClusterRestore | undefined;
  try {
    restore = readClusterRestore(properties, 'AWS::RDS::DBCluster', '');
  } catch {
    return out;
  }
  if (restore === undefined) return out;
  for (const key of unusedRestoreKeys(properties, restore)) {
    if ((DECLARED_ONLY_CLUSTER_KEYS as readonly string[]).includes(key) && !out.includes(key)) {
      out.push(key);
    }
  }
  return out;
}

export function canonicalizeDriftProperties(
  this: RDSProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::RDS::DBCluster' && resourceType !== 'AWS::RDS::DBInstance') {
    return properties;
  }
  let out: Record<string, unknown> | undefined;
  const set = (key: string, value: unknown): void => {
    out ??= { ...properties };
    out[key] = value;
  };
  if (Array.isArray(properties['AssociatedRoles'])) {
    set('AssociatedRoles', canonicalAssociatedRoles(properties['AssociatedRoles']));
  }
  if (resourceType !== 'AWS::RDS::DBCluster') {
    if (Array.isArray(properties['AdditionalStorageVolumes'])) {
      set(
        'AdditionalStorageVolumes',
        canonicalAdditionalStorageVolumes(properties['AdditionalStorageVolumes'])
      );
    }
    return out ?? properties;
  }
  for (const key of CLUSTER_BOOLEAN_SCALARS) {
    const value = properties[key];
    if (value === 'true' || value === 'false') set(key, value === 'true');
  }
  for (const key of [
    'PerformanceInsightsRetentionPeriod',
    'BacktrackWindow',
    'AllocatedStorage',
    'Iops',
  ]) {
    const value = properties[key];
    if (typeof value === 'string') {
      const parsed = retentionPeriodValue(value);
      if (typeof parsed === 'number') set(key, parsed);
    }
  }
  return out ?? properties;
}

export async function canonicalizeDriftPair(
  this: RDSProvider,
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties?: Record<string, unknown>
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  if (resourceType === 'AWS::RDS::DBCluster' || resourceType === 'AWS::RDS::DBInstance') {
    baseline = withDeclaredManagedPassword(baseline, properties);
    aws = await withDeclaredMasterSecretKey.call(this, baseline, aws);
  }
  if (resourceType === 'AWS::RDS::DBCluster') return clusterDriftPair.call(this, baseline, aws);
  if (resourceType === 'AWS::RDS::DBInstance') {
    aws = withDeclaredVolumeMembers(baseline, withDeclaredProcessorFeatures(baseline, aws));
    aws = await withDeclaredReplicationKey.call(this, baseline, aws);
  }
  if (resourceType !== 'AWS::RDS::DBInstance') return { baseline, aws };
  let region: string | undefined;
  for (const key of REPLICA_SOURCE_KEYS) {
    const recorded = baseline[key];
    const live = aws[key];
    if (typeof recorded !== 'string' || typeof live !== 'string' || recorded === live) continue;
    region ??= await this.getClient().config.region();
    if (sameReplicaSource(recorded, live, { region })) aws = { ...aws, [key]: recorded };
  }
  return { baseline, aws };
}

/**
 * A revert needs the declared ManageMasterUserPassword beside MasterUserSecret: RDS takes the
 * secret's KMS key only then.
 */
function withDeclaredManagedPassword(
  baseline: Record<string, unknown>,
  properties: Record<string, unknown> | undefined
): Record<string, unknown> {
  const declared = coerceCfnBoolean(properties?.['ManageMasterUserPassword']);
  if (declared === undefined) return baseline;
  return baseline['ManageMasterUserPassword'] === undefined
    ? { ...baseline, ManageMasterUserPassword: declared }
    : baseline;
}

/** Do not complete these missing baseline keys from the template: its provenance cannot be proven. */
async function clusterDriftPair(
  this: RDSProvider,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  let live = aws;
  const setLive = (key: string, value: unknown): void => {
    live = live === aws ? { ...aws } : live;
    live[key] = value;
  };
  const zones = baseline['AvailabilityZones'];
  const liveZones = aws['AvailabilityZones'];
  if (
    Array.isArray(zones) &&
    Array.isArray(liveZones) &&
    zones.every((zone) => typeof zone === 'string')
  ) {
    const names = new Set<unknown>(zones);
    const kept = (liveZones as unknown[]).filter((zone) => names.has(zone));
    if (kept.length !== liveZones.length) setLive('AvailabilityZones', kept);
  }
  const globalId = baseline['GlobalClusterIdentifier'];
  const liveGlobalId = aws['GlobalClusterIdentifier'];
  if (
    typeof globalId === 'string' &&
    typeof liveGlobalId === 'string' &&
    globalId !== liveGlobalId &&
    globalClusterIdOf(globalId) === globalClusterIdOf(liveGlobalId)
  ) {
    setLive('GlobalClusterIdentifier', globalId);
  }
  const source = baseline['ReplicationSourceIdentifier'];
  const liveSource = aws['ReplicationSourceIdentifier'];
  if (typeof source === 'string' && typeof liveSource === 'string' && source !== liveSource) {
    const region = await this.getClient().config.region();
    if (sameReplicaSource(source, liveSource, { region })) {
      setLive('ReplicationSourceIdentifier', source);
    }
  }
  if (
    typeof baseline['EnableGlobalWriteForwarding'] === 'boolean' &&
    !Object.hasOwn(aws, 'EnableGlobalWriteForwarding') &&
    !Object.hasOwn(aws, 'GlobalClusterIdentifier')
  ) {
    setLive('EnableGlobalWriteForwarding', baseline['EnableGlobalWriteForwarding']);
  }
  if (
    baseline['ClusterScalabilityType'] === 'standard' &&
    !Object.hasOwn(aws, 'ClusterScalabilityType')
  ) {
    setLive('ClusterScalabilityType', 'standard');
  }
  return { baseline, aws: live };
}

function globalClusterIdOf(id: string): string {
  return (id.split(':').pop() ?? id).toLowerCase();
}

function withDeclaredProcessorFeatures(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  const declared = baseline['ProcessorFeatures'];
  const live = aws['ProcessorFeatures'];
  if (!Array.isArray(declared) || !Array.isArray(live)) return aws;
  const names = new Set<unknown>();
  for (const item of declared as unknown[]) {
    if (item === null || typeof item !== 'object') return aws;
    names.add((item as Record<string, unknown>)['Name']);
  }
  const kept = (live as unknown[]).filter(
    (item) =>
      item !== null &&
      typeof item === 'object' &&
      names.has((item as Record<string, unknown>)['Name'])
  );
  return kept.length === live.length ? aws : { ...aws, ProcessorFeatures: kept };
}

export function canonicalizeUnsettledProperties(
  this: RDSProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  return this.canonicalizeDriftProperties(resourceType, properties);
}
