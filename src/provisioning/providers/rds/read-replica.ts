import {
  DescribeDBClustersCommand,
  DescribeDBInstancesCommand,
  RDSClient,
  type CreateDBInstanceReadReplicaCommandInput,
  type DBCluster,
  type DBInstance,
  type ModifyDBInstanceCommandInput,
  type Tag,
} from '@aws-sdk/client-rds';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { isKnownAwsRegionId } from '../../../utils/ecr-uri.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { RDSProvider } from '../rds-provider.js';
import { declaredPerformanceInsightsKmsKeyId } from './performance-insights-key.js';

/** cfn-verdict: rds-read-replica-source-change (dated in scripts/cfn-verdicts.ts, #8006) */

export const REPLICA_SOURCE_KEYS = [
  'SourceDBInstanceIdentifier',
  'SourceDBClusterIdentifier',
] as const;
export type ReplicaSourceKey = (typeof REPLICA_SOURCE_KEYS)[number];

export interface ReplicaSource {
  readonly key: ReplicaSourceKey;
  readonly value: string;
}

function sourceValue(
  properties: Record<string, unknown> | undefined,
  key: ReplicaSourceKey
): string | undefined {
  const value = properties?.[key];
  if (value == null || value === '') return undefined;
  return typeof value === 'string' ? value : undefined;
}

export function replicaSourceOf(
  properties: Record<string, unknown> | undefined
): string | undefined {
  return sourceValue(properties, 'SourceDBInstanceIdentifier');
}

export function declaredReplicaSource(
  properties: Record<string, unknown> | undefined
): ReplicaSource | undefined {
  for (const key of REPLICA_SOURCE_KEYS) {
    const value = sourceValue(properties, key);
    if (value !== undefined) return { key, value };
  }
  return undefined;
}

export function refuseMalformedReplicaSource(
  properties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  physicalId?: string
): void {
  for (const key of REPLICA_SOURCE_KEYS) {
    const value = properties[key];
    if (value == null || value === '' || typeof value === 'string') continue;
    throw markNonRetryable(
      new ProvisioningError(
        key === 'SourceDBInstanceIdentifier'
          ? `${resourceType} ${logicalId}: SourceDBInstanceIdentifier must be a string (the source DB instance's identifier or ARN)`
          : `${resourceType} ${logicalId}: SourceDBClusterIdentifier must be a string (the source Multi-AZ DB cluster's identifier or ARN)`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
}

export function refuseBothReplicaSources(
  properties: Record<string, unknown>,
  resourceType: string,
  logicalId: string
): void {
  if (REPLICA_SOURCE_KEYS.some((key) => sourceValue(properties, key) === undefined)) return;
  throw markNonRetryable(
    new ProvisioningError(
      `${resourceType} ${logicalId}: set either SourceDBInstanceIdentifier or SourceDBClusterIdentifier, not both (RDS refuses a read replica naming both sources); nothing was created`,
      resourceType,
      logicalId
    )
  );
}

const SDK_GLOBAL_PSEUDO_REGIONS: ReadonlySet<string> = new Set([
  'aws-global',
  'aws-cn-global',
  'aws-us-gov-global',
  'aws-iso-global',
  'aws-iso-b-global',
  'aws-iso-e-global',
  'aws-iso-f-global',
]);

export function refuseUnknownSourceRegion(
  properties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  replaying: boolean,
  warn: (message: string) => void
): void {
  const value = properties['SourceRegion'];
  if (value == null || (typeof value === 'string' && value.trim() === '')) return;
  if (typeof value === 'string') {
    const region = value.toLowerCase();
    if (isKnownAwsRegionId(region) || SDK_GLOBAL_PSEUDO_REGIONS.has(region)) return;
  }
  const message =
    typeof value === 'string'
      ? `${resourceType} ${logicalId}: Unknown source region (SourceRegion must name an AWS region, as CloudFormation requires)`
      : `${resourceType} ${logicalId}: SourceRegion must be a string (the replication source's region)`;
  if (replaying) {
    warn(`${message}; replaying a recorded state, so it is ignored (it is never sent to RDS)`);
    return;
  }
  throw markNonRetryable(new ProvisioningError(message, resourceType, logicalId));
}

export function replicaSourceRegion(source: string): string | undefined {
  if (!source.startsWith('arn:')) return undefined;
  const region = source.split(':')[3];
  return region === undefined || region === '' ? undefined : region;
}

export function replicaSourceName(source: string): string {
  return source.startsWith('arn:') ? (source.split(':').pop() ?? source) : source;
}

function replicaSourceScope(source: string): { region?: string; account?: string } {
  if (!source.startsWith('arn:')) return {};
  const [, , , region, account] = source.split(':');
  return {
    ...(region !== undefined && region !== '' && { region }),
    ...(account !== undefined && account !== '' && { account }),
  };
}

export function ownScopeOf(instanceArn: string | undefined): { region?: string; account?: string } {
  return instanceArn === undefined ? {} : replicaSourceScope(instanceArn);
}

/**
 * A bare identifier means the replica's own region and account. If that region is unknown, a bare
 * name and an ARN are not the same source.
 * cfn-verdict: rds-read-replica-source-change (dated in scripts/cfn-verdicts.ts, #8006)
 */
export function sameReplicaSource(
  a: string,
  b: string,
  own: { region?: string; account?: string }
): boolean {
  if (replicaSourceName(a).toLowerCase() !== replicaSourceName(b).toLowerCase()) return false;
  const sa = replicaSourceScope(a);
  const sb = replicaSourceScope(b);
  if (sa.region === undefined && sb.region === undefined) return true;
  const ra = sa.region ?? own.region;
  const rb = sb.region ?? own.region;
  if (ra === undefined || rb === undefined || ra !== rb) return false;
  const aa = sa.account ?? own.account;
  const ab = sb.account ?? own.account;
  return aa === undefined || ab === undefined || aa === ab;
}

function isSqlServer(engine: string | undefined): boolean {
  return engine === undefined || engine.includes('sqlserver');
}

function isOracleCdbEngine(engine: string | undefined): boolean {
  return engine === 'oracle-ee-cdb' || engine === 'oracle-se2-cdb';
}

const isTrue = (value: unknown): boolean => String(value) === 'true';
export const positive = (value: unknown): boolean => value != null && Number(value) > 0;
export const declared = (value: unknown): boolean => value != null && value !== '';

function storageDeclared(properties: Record<string, unknown>): boolean {
  return (
    declared(properties['AllocatedStorage']) ||
    positive(properties['Iops']) ||
    positive(properties['MaxAllocatedStorage']) ||
    positive(properties['StorageThroughput']) ||
    declared(properties['StorageType'])
  );
}

/**
 * Read by the value as declared: an ARN keeps its account, so a same-named local instance is never
 * read instead.
 */
export async function describeReplicaSource(
  this: RDSProvider,
  source: string
): Promise<DBInstance | undefined> {
  const sourceRegion = replicaSourceRegion(source);
  const ownRegion = await this.getClient().config.region();
  if (sourceRegion === undefined || sourceRegion === ownRegion) {
    return this.describeDBInstance(source);
  }
  return describeDBInstanceInRegion(source, sourceRegion);
}

export async function describeDBInstanceInRegion(
  identifier: string,
  region: string
): Promise<DBInstance | undefined> {
  const client = new RDSClient({ ...ambientClientDefaults(), region });
  try {
    const response = await client.send(
      new DescribeDBInstancesCommand({ DBInstanceIdentifier: identifier })
    );
    return response.DBInstances?.[0];
  } finally {
    client.destroy();
  }
}

export async function describeReplicaSourceCluster(
  this: RDSProvider,
  source: string
): Promise<DBCluster | undefined> {
  const sourceRegion = replicaSourceRegion(source);
  const ownRegion = await this.getClient().config.region();
  if (sourceRegion === undefined || sourceRegion === ownRegion) {
    return this.describeDBCluster(source);
  }
  const client = new RDSClient({ ...ambientClientDefaults(), region: sourceRegion });
  try {
    const response = await client.send(
      new DescribeDBClustersCommand({ DBClusterIdentifier: source })
    );
    return response.DBClusters?.[0];
  } finally {
    client.destroy();
  }
}

export async function replicaSourceStatus(
  this: RDSProvider,
  source: ReplicaSource
): Promise<string | undefined> {
  return source.key === 'SourceDBClusterIdentifier'
    ? (await describeReplicaSourceCluster.call(this, source.value))?.Status
    : (await describeReplicaSource.call(this, source.value))?.DBInstanceStatus;
}

export async function replicaEngine(
  this: RDSProvider,
  properties: Record<string, unknown>,
  source: ReplicaSource
): Promise<string | undefined> {
  const declaredEngine = properties['Engine'];
  if (typeof declaredEngine === 'string' && declaredEngine !== '') return declaredEngine;
  if (source.key === 'SourceDBClusterIdentifier') {
    const cluster = await describeReplicaSourceCluster.call(this, source.value);
    if (cluster === undefined) {
      throw new Error(
        `DescribeDBClusters reported no source DB cluster ${source.value} for the read replica`
      );
    }
    return cluster.Engine;
  }
  const instance = await describeReplicaSource.call(this, source.value);
  if (instance === undefined) {
    throw new Error(
      `DescribeDBInstances reported no source DB instance ${source.value} for the read replica`
    );
  }
  return instance.Engine;
}

export interface ReplicaCreateParts {
  readonly identifier: string;
  readonly source: ReplicaSource;
  readonly engine: string | undefined;
  readonly currentRegion: string | undefined;
  readonly tags: Tag[];
  readonly logExports: string[] | undefined;
}

export function replicaCreateInput(
  properties: Record<string, unknown>,
  parts: ReplicaCreateParts
): CreateDBInstanceReadReplicaCommandInput {
  const p = properties;
  const sourceRegion = replicaSourceRegion(parts.source.value);
  const crossRegion =
    parts.source.key === 'SourceDBInstanceIdentifier' &&
    sourceRegion !== undefined &&
    sourceRegion !== parts.currentRegion;
  const vpcSecurityGroups = p['VPCSecurityGroups'];
  return {
    DBInstanceIdentifier: parts.identifier,
    ...(parts.source.key === 'SourceDBClusterIdentifier'
      ? { SourceDBClusterIdentifier: parts.source.value }
      : { SourceDBInstanceIdentifier: parts.source.value }),
    ...(p['AutoMinorVersionUpgrade'] != null && {
      AutoMinorVersionUpgrade: p['AutoMinorVersionUpgrade'] as boolean,
    }),
    ...(p['AvailabilityZone'] != null && { AvailabilityZone: p['AvailabilityZone'] as string }),
    ...(p['CopyTagsToSnapshot'] != null && {
      CopyTagsToSnapshot: p['CopyTagsToSnapshot'] as boolean,
    }),
    ...(p['DatabaseInsightsMode'] != null && {
      DatabaseInsightsMode: p[
        'DatabaseInsightsMode'
      ] as CreateDBInstanceReadReplicaCommandInput['DatabaseInsightsMode'],
    }),
    ...(p['DBInstanceClass'] != null && { DBInstanceClass: p['DBInstanceClass'] as string }),
    ...(p['DBSubnetGroupName'] != null && {
      DBSubnetGroupName: p['DBSubnetGroupName'] as string,
    }),
    ...(p['DeletionProtection'] != null && {
      DeletionProtection: p['DeletionProtection'] as boolean,
    }),
    ...(p['DedicatedLogVolume'] != null && {
      DedicatedLogVolume: p['DedicatedLogVolume'] as boolean,
    }),
    ...(parts.logExports !== undefined &&
      parts.logExports.length > 0 && { EnableCloudwatchLogsExports: parts.logExports }),
    ...(p['EnableIAMDatabaseAuthentication'] != null && {
      EnableIAMDatabaseAuthentication: p['EnableIAMDatabaseAuthentication'] as boolean,
    }),
    ...(p['EnablePerformanceInsights'] != null && {
      EnablePerformanceInsights: p['EnablePerformanceInsights'] as boolean,
    }),
    ...(p['KmsKeyId'] != null && { KmsKeyId: p['KmsKeyId'] as string }),
    ...(p['MonitoringInterval'] != null && {
      MonitoringInterval: Number(p['MonitoringInterval']),
    }),
    ...(p['MonitoringRoleArn'] != null && { MonitoringRoleArn: p['MonitoringRoleArn'] as string }),
    ...(p['MultiAZ'] != null && { MultiAZ: p['MultiAZ'] as boolean }),
    ...(p['NetworkType'] != null && { NetworkType: p['NetworkType'] as string }),
    ...(p['OptionGroupName'] != null && { OptionGroupName: p['OptionGroupName'] as string }),
    ...(declaredPerformanceInsightsKmsKeyId(p) !== undefined && {
      PerformanceInsightsKMSKeyId: declaredPerformanceInsightsKmsKeyId(p),
    }),
    ...(p['PerformanceInsightsRetentionPeriod'] != null && {
      PerformanceInsightsRetentionPeriod: Number(p['PerformanceInsightsRetentionPeriod']),
    }),
    ...(p['Port'] != null && { Port: Number(p['Port']) }),
    ...(p['PubliclyAccessible'] != null && {
      PubliclyAccessible: p['PubliclyAccessible'] as boolean,
    }),
    ...(Array.isArray(vpcSecurityGroups) &&
      vpcSecurityGroups.length > 0 && { VpcSecurityGroupIds: vpcSecurityGroups as string[] }),
    ...(!isSqlServer(parts.engine) && {
      ...(p['AllocatedStorage'] != null && { AllocatedStorage: Number(p['AllocatedStorage']) }),
      ...(p['Iops'] != null && { Iops: Number(p['Iops']) }),
      ...(p['StorageThroughput'] != null && { StorageThroughput: Number(p['StorageThroughput']) }),
      ...(p['StorageType'] != null && { StorageType: p['StorageType'] as string }),
    }),
    ...(crossRegion &&
      parts.engine?.toLowerCase().startsWith('mysql') === true &&
      p['DBParameterGroupName'] != null && {
        DBParameterGroupName: p['DBParameterGroupName'] as string,
      }),
    ...(parts.tags.length > 0 && { Tags: parts.tags }),
  };
}

export function replicaNeedsModifyAfterCreate(
  properties: Record<string, unknown>,
  engine: string | undefined,
  liveEngine: string | undefined
): boolean {
  const p = properties;
  return (
    declared(p['CACertificateIdentifier']) ||
    declared(p['DBParameterGroupName']) ||
    declared(p['EngineVersion']) ||
    declared(p['MasterUserPassword']) ||
    declared(p['PreferredBackupWindow']) ||
    declared(p['PreferredMaintenanceWindow']) ||
    declared(p['MonitoringRoleArn']) ||
    positive(p['BackupRetentionPeriod']) ||
    positive(p['MonitoringInterval']) ||
    (isSqlServer(engine) && storageDeclared(p)) ||
    isTrue(p['ManageMasterUserPassword']) ||
    isTrue(p['DeletionProtection']) ||
    isTrue(p['EnablePerformanceInsights']) ||
    isOracleCdbConversion(liveEngine, p['Engine'])
  );
}

function isOracleCdbConversion(liveEngine: string | undefined, desired: unknown): boolean {
  if (liveEngine === undefined || typeof desired !== 'string') return false;
  const live = liveEngine.toLowerCase();
  const next = desired.toLowerCase();
  return (
    (live === 'oracle-ee' && next === 'oracle-ee-cdb') ||
    (live === 'oracle-se2' && next === 'oracle-se2-cdb')
  );
}

export function replicaModifyAfterCreateInput(
  properties: Record<string, unknown>,
  identifier: string,
  engine: string | undefined
): ModifyDBInstanceCommandInput {
  const p = properties;
  const masterUserSecret = p['MasterUserSecret'] as { KmsKeyId?: string } | undefined;
  return {
    DBInstanceIdentifier: identifier,
    ApplyImmediately: true,
    ...(p['AllowMajorVersionUpgrade'] != null && {
      AllowMajorVersionUpgrade: p['AllowMajorVersionUpgrade'] as boolean,
    }),
    ...(p['BackupRetentionPeriod'] != null && {
      BackupRetentionPeriod: Number(p['BackupRetentionPeriod']),
    }),
    ...(p['CACertificateIdentifier'] != null && {
      CACertificateIdentifier: p['CACertificateIdentifier'] as string,
    }),
    ...(p['DatabaseInsightsMode'] != null && {
      DatabaseInsightsMode: p[
        'DatabaseInsightsMode'
      ] as ModifyDBInstanceCommandInput['DatabaseInsightsMode'],
    }),
    ...(p['DBParameterGroupName'] != null && {
      DBParameterGroupName: p['DBParameterGroupName'] as string,
    }),
    ...(p['DeletionProtection'] != null && {
      DeletionProtection: p['DeletionProtection'] as boolean,
    }),
    ...(p['EnablePerformanceInsights'] != null && {
      EnablePerformanceInsights: p['EnablePerformanceInsights'] as boolean,
    }),
    ...(p['EngineVersion'] != null && {
      EngineVersion: String(p['EngineVersion'] as string | number),
    }),
    ...(p['ManageMasterUserPassword'] != null && {
      ManageMasterUserPassword: p['ManageMasterUserPassword'] as boolean,
    }),
    ...(p['MasterUserPassword'] != null && {
      MasterUserPassword: p['MasterUserPassword'] as string,
    }),
    ...(masterUserSecret?.KmsKeyId != null && {
      MasterUserSecretKmsKeyId: masterUserSecret.KmsKeyId,
    }),
    ...(p['MaxAllocatedStorage'] != null && {
      MaxAllocatedStorage: Number(p['MaxAllocatedStorage']),
    }),
    ...(p['MonitoringInterval'] != null && {
      MonitoringInterval: Number(p['MonitoringInterval']),
    }),
    ...(p['MonitoringRoleArn'] != null && { MonitoringRoleArn: p['MonitoringRoleArn'] as string }),
    ...(p['PerformanceInsightsRetentionPeriod'] != null && {
      PerformanceInsightsRetentionPeriod: Number(p['PerformanceInsightsRetentionPeriod']),
    }),
    ...(declaredPerformanceInsightsKmsKeyId(p) !== undefined && {
      PerformanceInsightsKMSKeyId: declaredPerformanceInsightsKmsKeyId(p),
    }),
    ...(p['PreferredBackupWindow'] != null && {
      PreferredBackupWindow: p['PreferredBackupWindow'] as string,
    }),
    ...(p['PreferredMaintenanceWindow'] != null && {
      PreferredMaintenanceWindow: p['PreferredMaintenanceWindow'] as string,
    }),
    ...(isSqlServer(engine) &&
      storageDeclared(p) && {
        ...(p['AllocatedStorage'] != null && { AllocatedStorage: Number(p['AllocatedStorage']) }),
        ...(p['Iops'] != null && { Iops: Number(p['Iops']) }),
        ...(p['StorageThroughput'] != null && {
          StorageThroughput: Number(p['StorageThroughput']),
        }),
        ...(p['StorageType'] != null && { StorageType: p['StorageType'] as string }),
      }),
    ...(engine !== undefined && isOracleCdbEngine(engine) && { Engine: engine }),
  };
}

export interface ReplicaSourceChange {
  readonly kind: 'unchanged' | 'promote' | 'immutable';
  readonly keys: readonly ReplicaSourceKey[];
  readonly removed: readonly ReplicaSourceKey[];
}

export function replicaSourceChange(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): ReplicaSourceChange {
  const changed = REPLICA_SOURCE_KEYS.filter(
    (key) => sourceValue(properties, key) !== sourceValue(previousProperties, key)
  );
  if (changed.length === 0) return { kind: 'unchanged', keys: [], removed: [] };
  const added = changed.filter((key) => sourceValue(properties, key) !== undefined);
  const removed = changed.filter((key) => !added.includes(key));
  return added.length === 0
    ? { kind: 'promote', keys: changed, removed }
    : { kind: 'immutable', keys: added, removed };
}

export function liveReplicaSource(
  instance: DBInstance | undefined,
  key: ReplicaSourceKey
): string | undefined {
  const value =
    key === 'SourceDBClusterIdentifier'
      ? instance?.ReadReplicaSourceDBClusterIdentifier
      : instance?.ReadReplicaSourceDBInstanceIdentifier;
  return value === undefined || value === '' ? undefined : value;
}

export function withPreviousReplicaSource(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): Record<string, unknown> {
  const {
    SourceDBInstanceIdentifier: _instance,
    SourceDBClusterIdentifier: _cluster,
    ...rest
  } = properties;
  const kept: Record<string, unknown> = { ...rest };
  for (const key of REPLICA_SOURCE_KEYS) {
    if (previousProperties[key] !== undefined) kept[key] = previousProperties[key];
  }
  return kept;
}

export function isLiveReadReplica(instance: DBInstance | undefined): boolean {
  return (
    (instance?.ReadReplicaSourceDBInstanceIdentifier ?? '') !== '' ||
    (instance?.ReadReplicaSourceDBClusterIdentifier ?? '') !== ''
  );
}
