import {
  DescribeDBClusterSnapshotsCommand,
  DescribeDBSnapshotsCommand,
  type DBInstance,
  type ProcessorFeature,
  type RestoreDBInstanceFromDBSnapshotCommandInput,
  type Tag,
} from '@aws-sdk/client-rds';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import type { RDSProvider } from '../rds-provider.js';
import { engineLifecycleSupportOf } from './instance-members.js';
import { declared, positive } from './read-replica.js';

export const SNAPSHOT_RESTORE_KEYS = [
  'DBSnapshotIdentifier',
  'DBClusterSnapshotIdentifier',
] as const;

export interface InstanceSnapshotRestore {
  dbSnapshotIdentifier: string | undefined;
  dbClusterSnapshotIdentifier: string | undefined;
}

/** Refuse non-strings on state replay too: falling through would create an EMPTY instance. */
export function readInstanceSnapshotRestore(
  properties: Record<string, unknown>,
  resourceType: string,
  logicalId: string
): InstanceSnapshotRestore | undefined {
  const read = (key: (typeof SNAPSHOT_RESTORE_KEYS)[number]): string | undefined => {
    const value = properties[key];
    if (value == null || value === '') return undefined;
    if (typeof value === 'string') return value;
    throw markNonRetryable(
      new ProvisioningError(
        `${resourceType} ${logicalId}: ${key} must be a string (the snapshot's identifier or ARN); nothing was changed.`,
        resourceType,
        logicalId
      )
    );
  };
  const dbSnapshotIdentifier = read('DBSnapshotIdentifier');
  const dbClusterSnapshotIdentifier = read('DBClusterSnapshotIdentifier');
  if (dbSnapshotIdentifier === undefined && dbClusterSnapshotIdentifier === undefined) {
    return undefined;
  }
  return { dbSnapshotIdentifier, dbClusterSnapshotIdentifier };
}

export function declaredSnapshotKeys(properties: Record<string, unknown>): string[] {
  return SNAPSHOT_RESTORE_KEYS.filter((key) => {
    const value = properties[key];
    return value != null && value !== '';
  });
}

export interface SnapshotRestoreSource {
  engine: string | undefined;
  multiAZ: boolean | undefined;
}

const MIRRORING_SQL_SERVER_ENGINES: ReadonlySet<string> = new Set(['sqlserver-ee', 'sqlserver-se']);

export async function readSnapshotRestoreSource(
  this: RDSProvider,
  properties: Record<string, unknown>,
  restore: InstanceSnapshotRestore,
  resourceType: string,
  logicalId: string,
  mask: ((text: string) => string) | undefined
): Promise<SnapshotRestoreSource> {
  const declaredEngine = properties['Engine'];
  let engine =
    typeof declaredEngine === 'string' && declaredEngine !== '' ? declaredEngine : undefined;
  const declaredMultiAZ = properties['MultiAZ'];
  let multiAZ = declaredMultiAZ == null ? undefined : coerceCfnBoolean(declaredMultiAZ);
  const wrapReadError = (what: string, error: unknown): ProvisioningError =>
    this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create DBInstance ${logicalId}: reading the ${what} failed, so nothing was changed: ${text}`,
          resourceType,
          logicalId,
          undefined,
          error instanceof Error ? error : undefined
        )
    );
  const refuseNotFound = (key: string, value: string, noun: string): never => {
    throw markNonRetryable(
      new ProvisioningError(
        (mask ?? ((text: string) => text))(
          safeMsg`${resourceType} ${logicalId}: ${key} ${value} does not name a ${noun} this account can read, so there is nothing to restore; nothing was changed.`
        ),
        resourceType,
        logicalId
      )
    );
  };
  const snapshot = restore.dbSnapshotIdentifier;
  if (snapshot !== undefined && (engine === undefined || multiAZ !== true)) {
    let snapshotEngine: string | undefined;
    let found = false;
    try {
      const response = await this.getClient().send(
        new DescribeDBSnapshotsCommand({ DBSnapshotIdentifier: snapshot })
      );
      const described = response.DBSnapshots?.[0];
      found = described !== undefined;
      snapshotEngine = described?.Engine;
    } catch (error) {
      if (!this.isNotFoundError(error, 'DBSnapshotNotFoundFault')) {
        throw wrapReadError('restore snapshot', error);
      }
    }
    if (!found) refuseNotFound('DBSnapshotIdentifier', snapshot, 'DB snapshot');
    engine ??= snapshotEngine;
    if (declaredMultiAZ == null) {
      multiAZ =
        snapshotEngine !== undefined && MIRRORING_SQL_SERVER_ENGINES.has(snapshotEngine)
          ? undefined
          : false;
    }
  } else if (engine === undefined && snapshot === undefined) {
    const clusterSnapshot = restore.dbClusterSnapshotIdentifier as string;
    let found = false;
    try {
      const response = await this.getClient().send(
        new DescribeDBClusterSnapshotsCommand({ DBClusterSnapshotIdentifier: clusterSnapshot })
      );
      const described = response.DBClusterSnapshots?.[0];
      found = described !== undefined;
      engine = described?.Engine;
    } catch (error) {
      if (!this.isNotFoundError(error, 'DBClusterSnapshotNotFoundFault')) {
        throw wrapReadError('restore cluster snapshot', error);
      }
    }
    if (!found) {
      refuseNotFound(
        'DBClusterSnapshotIdentifier',
        clusterSnapshot,
        'Multi-AZ DB cluster snapshot'
      );
    }
  }
  return { engine, multiAZ };
}

function isSqlServer(engine: string | undefined): boolean {
  return engine === undefined || engine.includes('sqlserver');
}

function isOracleCdbEngine(engine: string | undefined): boolean {
  return engine === 'oracle-ee-cdb' || engine === 'oracle-se2-cdb';
}

export interface SnapshotRestoreParts {
  readonly identifier: string;
  readonly restore: InstanceSnapshotRestore;
  readonly source: SnapshotRestoreSource;
  readonly tags: Tag[];
  readonly logExports: string[] | undefined;
  readonly processor: {
    features?: ProcessorFeature[] | undefined;
    useDefault?: boolean | undefined;
  };
}

export function snapshotRestoreInput(
  properties: Record<string, unknown>,
  parts: SnapshotRestoreParts
): RestoreDBInstanceFromDBSnapshotCommandInput {
  const p = properties;
  const engine = parts.source.engine;
  const vpcSecurityGroups = p['VPCSecurityGroups'];
  const lifecycle = engineLifecycleSupportOf(p);
  return {
    DBInstanceIdentifier: parts.identifier,
    ...(parts.restore.dbSnapshotIdentifier !== undefined && {
      DBSnapshotIdentifier: parts.restore.dbSnapshotIdentifier,
    }),
    ...(parts.restore.dbClusterSnapshotIdentifier !== undefined && {
      DBClusterSnapshotIdentifier: parts.restore.dbClusterSnapshotIdentifier,
    }),
    ...(p['AutoMinorVersionUpgrade'] != null && {
      AutoMinorVersionUpgrade: p['AutoMinorVersionUpgrade'] as boolean,
    }),
    ...(p['AvailabilityZone'] != null && { AvailabilityZone: p['AvailabilityZone'] as string }),
    ...(p['CopyTagsToSnapshot'] != null && {
      CopyTagsToSnapshot: p['CopyTagsToSnapshot'] as boolean,
    }),
    ...(p['DBInstanceClass'] != null && { DBInstanceClass: p['DBInstanceClass'] as string }),
    ...(p['DBName'] != null && { DBName: p['DBName'] as string }),
    ...(p['DBParameterGroupName'] != null && {
      DBParameterGroupName: p['DBParameterGroupName'] as string,
    }),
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
    ...(engine !== undefined && !isOracleCdbEngine(engine) && { Engine: engine }),
    ...(p['LicenseModel'] != null && { LicenseModel: p['LicenseModel'] as string }),
    ...(parts.source.multiAZ !== undefined && { MultiAZ: parts.source.multiAZ }),
    ...(p['NetworkType'] != null && { NetworkType: p['NetworkType'] as string }),
    ...(p['OptionGroupName'] != null && { OptionGroupName: p['OptionGroupName'] as string }),
    ...(p['Port'] != null && { Port: Number(p['Port']) }),
    ...(parts.processor.features !== undefined && { ProcessorFeatures: parts.processor.features }),
    ...(parts.processor.useDefault !== undefined && {
      UseDefaultProcessorFeatures: parts.processor.useDefault,
    }),
    ...(p['PubliclyAccessible'] != null && {
      PubliclyAccessible: p['PubliclyAccessible'] as boolean,
    }),
    ...(Array.isArray(vpcSecurityGroups) &&
      vpcSecurityGroups.length > 0 && { VpcSecurityGroupIds: vpcSecurityGroups as string[] }),
    ...(lifecycle !== undefined && { EngineLifecycleSupport: lifecycle }),
    ...(!isSqlServer(engine) && {
      ...(p['AllocatedStorage'] != null && { AllocatedStorage: Number(p['AllocatedStorage']) }),
      ...(p['Iops'] != null && { Iops: Number(p['Iops']) }),
      ...(p['StorageThroughput'] != null && { StorageThroughput: Number(p['StorageThroughput']) }),
      ...(p['StorageType'] != null && { StorageType: p['StorageType'] as string }),
    }),
    ...(parts.tags.length > 0 && { Tags: parts.tags }),
  };
}

export function unusedSnapshotRestoreKeys(properties: Record<string, unknown>): string[] {
  return [
    'KmsKeyId',
    'CharacterSetName',
    'NcharCharacterSetName',
    'Timezone',
    'AdditionalStorageVolumes',
    'DBClusterIdentifier',
    'PromotionTier',
    'MasterUserAuthenticationType',
  ].filter((key) => {
    const value = properties[key];
    if (value == null || value === '') return false;
    return !(Array.isArray(value) && value.length === 0);
  });
}

export function followUpOnlyKeys(
  properties: Record<string, unknown>,
  kind: 'replica' | 'restore' | 'pitr'
): string[] {
  return [
    ...(kind === 'pitr' ? [] : ['MaxAllocatedStorage']),
    'AllowMajorVersionUpgrade',
    'MasterUserSecret',
    ...(kind !== 'replica'
      ? [
          'DatabaseInsightsMode',
          'PerformanceInsightsRetentionPeriod',
          'PerformanceInsightsKMSKeyId',
        ]
      : []),
  ].filter((key) => {
    const value = properties[key];
    if (key === 'MaxAllocatedStorage' || key === 'PerformanceInsightsRetentionPeriod') {
      return positive(value);
    }
    if (key === 'MasterUserSecret') {
      return declared((value as { KmsKeyId?: unknown } | null | undefined)?.KmsKeyId);
    }
    return declared(value) && value !== false && value !== 'false';
  });
}

export function snapshotRestoredDifferences(
  properties: Record<string, unknown>,
  instance: DBInstance
): string[] {
  const differences: string[] = [];
  const username = properties['MasterUsername'];
  if (
    typeof username === 'string' &&
    username !== '' &&
    instance.MasterUsername !== undefined &&
    username !== instance.MasterUsername
  ) {
    differences.push('MasterUsername');
  }
  const encrypted =
    properties['StorageEncrypted'] == null
      ? undefined
      : coerceCfnBoolean(properties['StorageEncrypted']);
  if (
    encrypted !== undefined &&
    instance.StorageEncrypted !== undefined &&
    encrypted !== instance.StorageEncrypted
  ) {
    differences.push('StorageEncrypted');
  }
  return differences;
}

function createTimeKeySet(key: string, value: unknown): boolean {
  if (key === 'UseLatestRestorableTime') return coerceCfnBoolean(value) === true;
  return value != null && value !== '';
}

function sameCreateTimeValue(key: string, a: unknown, b: unknown): boolean {
  if (a === b) return true;
  return key === 'UseLatestRestorableTime' && coerceCfnBoolean(a) === coerceCfnBoolean(b);
}

export function changedCreateTimeKeys(
  keys: readonly string[],
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  /**
   * Records keep secrets as `{{resolve:...}}` or `***`, so prefer changedProperties; a value equal
   * to the record is never a change.
   */
  changedProperties?: ReadonlySet<string>,
  noEchoOnly?: ReadonlySet<string>
): string[] {
  return keys.filter((key) => {
    const desired = properties[key];
    if (!createTimeKeySet(key, desired)) return false;
    if (sameCreateTimeValue(key, desired, previousProperties[key])) return false;
    if (noEchoOnly?.has(key) === true) return false;
    if (changedProperties !== undefined) return changedProperties.has(key);
    return true;
  });
}

export function unconfirmedCreateTimeKeys(
  keys: readonly string[],
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  noEchoOnly: ReadonlySet<string> | undefined
): string[] {
  if (noEchoOnly === undefined) return [];
  return keys.filter((key) => {
    const desired = properties[key];
    if (!createTimeKeySet(key, desired)) return false;
    return !sameCreateTimeValue(key, desired, previousProperties[key]) && noEchoOnly.has(key);
  });
}
