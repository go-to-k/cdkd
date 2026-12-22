import {
  DescribeDBInstanceAutomatedBackupsCommand,
  DescribeDBInstancesCommand,
  type DBInstanceAutomatedBackup,
  type ProcessorFeature,
  type RestoreDBInstanceToPointInTimeCommandInput,
  type Tag,
} from '@aws-sdk/client-rds';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import {
  POINT_IN_TIME_NO_SOURCE_REASON,
  declaresInstancePointInTime,
  pointInTimeTemplateRefusal,
} from '../../restore-source-guard.js';
import { RESOURCE_NOT_FOUND, type ResourceNotFound } from '../../../types/resource.js';
import type { RDSProvider } from '../rds-provider.js';
import { parseZonedTimestamp } from './zoned-timestamp.js';
import { engineLifecycleSupportOf } from './instance-members.js';
import { describeReplicaSource } from './read-replica.js';

/**
 * A point-in-time key wins over replica source and snapshot keys; SourceDBInstanceIdentifier is
 * then the restore source.
 */

export const POINT_IN_TIME_KEYS = [
  'RestoreTime',
  'UseLatestRestorableTime',
  'SourceDBInstanceAutomatedBackupsArn',
  'SourceDbiResourceId',
] as const;

export interface InstancePointInTimeRestore {
  restoreTime: Date | undefined;
  useLatestRestorableTime: boolean | undefined;
  sourceDBInstanceIdentifier: string | undefined;
  sourceDbiResourceId: string | undefined;
  sourceDBInstanceAutomatedBackupsArn: string | undefined;
}

export function declaresPointInTimeRestore(
  properties: Record<string, unknown> | undefined
): boolean {
  return properties !== undefined && declaresInstancePointInTime(properties);
}

// cfn-verdict: rds-instance-pitr-shape (dated in scripts/cfn-verdicts.ts, #8006)
/**
 * Refusals apply on state replay too: falling through would create an EMPTY instance where a
 * restore was meant.
 */
export function readInstancePointInTimeRestore(
  properties: Record<string, unknown>,
  resourceType: string,
  logicalId: string
): InstancePointInTimeRestore | undefined {
  const refuse = (reason: string): never => {
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`${resourceType} ${logicalId}: ${reason}, as CloudFormation requires; nothing was changed.`,
        resourceType,
        logicalId
      )
    );
  };
  const reason = pointInTimeTemplateRefusal(properties);
  if (reason !== undefined && reason !== POINT_IN_TIME_NO_SOURCE_REASON) return refuse(reason);
  const declaredTime = properties['RestoreTime'];
  // A blank RestoreTime is sent as no time but still makes the create a point-in-time restore.
  const restoreTime =
    typeof declaredTime === 'string' && declaredTime.trim() !== ''
      ? parseZonedTimestamp(declaredTime)
      : undefined;
  const useLatestRestorableTime =
    properties['UseLatestRestorableTime'] == null
      ? undefined
      : coerceCfnBoolean(properties['UseLatestRestorableTime']);
  const stringKey = (key: string): string | undefined => {
    const value = properties[key];
    return typeof value === 'string' && value !== '' ? value : undefined;
  };
  const sourceDBInstanceAutomatedBackupsArn = stringKey('SourceDBInstanceAutomatedBackupsArn');
  const sourceDbiResourceId = stringKey('SourceDbiResourceId');
  if (!declaresInstancePointInTime(properties)) return undefined;
  const source = properties['SourceDBInstanceIdentifier'];
  return {
    restoreTime,
    useLatestRestorableTime,
    sourceDBInstanceIdentifier: typeof source === 'string' && source !== '' ? source : undefined,
    sourceDbiResourceId,
    sourceDBInstanceAutomatedBackupsArn,
  };
}

export async function pointInTimeRestoreEngine(
  this: RDSProvider,
  properties: Record<string, unknown>,
  restore: InstancePointInTimeRestore,
  resourceType: string,
  logicalId: string,
  mask: ((text: string) => string) | undefined
): Promise<string | undefined> {
  const declaredEngine = properties['Engine'];
  if (typeof declaredEngine === 'string' && declaredEngine !== '') return declaredEngine;
  const masked = mask ?? ((text: string) => text);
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
  const refuseNotFound = (key: string, value: string, noun: string, why?: string): never => {
    throw markNonRetryable(
      new ProvisioningError(
        masked(
          why === undefined
            ? safeMsg`${resourceType} ${logicalId}: ${key} ${value} does not name ${noun} this account can read, so there is nothing to restore; nothing was changed.`
            : safeMsg`${resourceType} ${logicalId}: ${key} ${value} ${why}; nothing was changed.`
        ),
        resourceType,
        logicalId
      )
    );
  };
  const read = async <T>(
    what: string,
    notFoundFault: string,
    call: () => Promise<T | undefined>
  ): Promise<T | undefined> => {
    try {
      return await call();
    } catch (error) {
      if (this.isNotFoundError(error, notFoundFault)) return undefined;
      throw wrapReadError(what, error);
    }
  };
  if (restore.sourceDBInstanceIdentifier !== undefined) {
    const source = restore.sourceDBInstanceIdentifier;
    const instance = await read('restore source', 'DBInstanceNotFoundFault', () =>
      describeReplicaSource.call(this, source)
    );
    if (instance === undefined) {
      return refuseNotFound('SourceDBInstanceIdentifier', source, 'a DB instance');
    }
    return instance.Engine;
  }
  if (restore.sourceDbiResourceId !== undefined) {
    const resourceId = restore.sourceDbiResourceId;
    const instance = await read('restore source', 'DBInstanceNotFoundFault', async () => {
      const response = await this.getClient().send(
        new DescribeDBInstancesCommand({
          Filters: [{ Name: 'dbi-resource-id', Values: [resourceId] }],
        })
      );
      return response.DBInstances?.[0];
    });
    if (instance === undefined) {
      // Retained backups of a deleted instance are a valid restore source, but the CloudFormation
      // handler reads the engine only from a live instance.
      return refuseNotFound(
        'SourceDbiResourceId',
        resourceId,
        'a DB instance',
        "names no live DB instance this account can read, so cdkd cannot read the engine to restore; declare Engine (a deleted instance's retained automated backups restore with it declared), as CloudFormation requires"
      );
    }
    return instance.Engine;
  }
  if (restore.sourceDBInstanceAutomatedBackupsArn !== undefined) {
    const arn = restore.sourceDBInstanceAutomatedBackupsArn;
    const backup = await read(
      'restore automated backup',
      'DBInstanceAutomatedBackupNotFoundFault',
      async () => {
        const response = await this.getClient().send(
          new DescribeDBInstanceAutomatedBackupsCommand({ DBInstanceAutomatedBackupsArn: arn })
        );
        return response.DBInstanceAutomatedBackups?.[0];
      }
    );
    if (backup === undefined) {
      return refuseNotFound('SourceDBInstanceAutomatedBackupsArn', arn, 'an automated backup');
    }
    return backup.Engine;
  }
  throw markNonRetryable(
    new ProvisioningError(
      safeMsg`${resourceType} ${logicalId}: ${POINT_IN_TIME_NO_SOURCE_REASON}. Nothing was changed.`,
      resourceType,
      logicalId
    )
  );
}

function isSqlServer(engine: string | undefined): boolean {
  return engine === undefined || engine.includes('sqlserver');
}

function isOracleCdbEngine(engine: string | undefined): boolean {
  return engine === 'oracle-ee-cdb' || engine === 'oracle-se2-cdb';
}

export interface PointInTimeRestoreParts {
  readonly identifier: string;
  readonly restore: InstancePointInTimeRestore;
  readonly engine: string | undefined;
  readonly tags: Tag[];
  readonly logExports: string[] | undefined;
  readonly processor: {
    features?: ProcessorFeature[] | undefined;
    useDefault?: boolean | undefined;
  };
}

/**
 * On SQL Server, storage members ride the after-create modify. Unlike snapshot restore, MultiAZ
 * has no default.
 */
export function pointInTimeRestoreInput(
  properties: Record<string, unknown>,
  parts: PointInTimeRestoreParts
): RestoreDBInstanceToPointInTimeCommandInput {
  const p = properties;
  const { restore, engine } = parts;
  const vpcSecurityGroups = p['VPCSecurityGroups'];
  const lifecycle = engineLifecycleSupportOf(p);
  return {
    TargetDBInstanceIdentifier: parts.identifier,
    ...(restore.sourceDBInstanceIdentifier !== undefined && {
      SourceDBInstanceIdentifier: restore.sourceDBInstanceIdentifier,
    }),
    ...(restore.sourceDbiResourceId !== undefined && {
      SourceDbiResourceId: restore.sourceDbiResourceId,
    }),
    ...(restore.sourceDBInstanceAutomatedBackupsArn !== undefined && {
      SourceDBInstanceAutomatedBackupsArn: restore.sourceDBInstanceAutomatedBackupsArn,
    }),
    ...(restore.restoreTime !== undefined && { RestoreTime: restore.restoreTime }),
    ...(restore.useLatestRestorableTime !== undefined && {
      UseLatestRestorableTime: restore.useLatestRestorableTime,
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
    ...(p['DedicatedLogVolume'] != null && {
      DedicatedLogVolume: p['DedicatedLogVolume'] as boolean,
    }),
    ...(p['DeletionProtection'] != null && {
      DeletionProtection: p['DeletionProtection'] as boolean,
    }),
    ...(parts.logExports !== undefined &&
      parts.logExports.length > 0 && { EnableCloudwatchLogsExports: parts.logExports }),
    ...(p['EnableIAMDatabaseAuthentication'] != null && {
      EnableIAMDatabaseAuthentication: p['EnableIAMDatabaseAuthentication'] as boolean,
    }),
    ...(engine !== undefined && !isOracleCdbEngine(engine) && { Engine: engine }),
    ...(p['LicenseModel'] != null && { LicenseModel: p['LicenseModel'] as string }),
    ...(p['MaxAllocatedStorage'] != null && {
      MaxAllocatedStorage: Number(p['MaxAllocatedStorage']),
    }),
    ...(p['MultiAZ'] != null && { MultiAZ: p['MultiAZ'] as boolean }),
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

export function unusedPointInTimeRestoreKeys(properties: Record<string, unknown>): string[] {
  return [
    'KmsKeyId',
    'CharacterSetName',
    'NcharCharacterSetName',
    'Timezone',
    'AdditionalStorageVolumes',
    'DBClusterIdentifier',
    'PromotionTier',
    'MasterUserAuthenticationType',
    'SourceDBClusterIdentifier',
  ].filter((key) => {
    const value = properties[key];
    if (value == null || value === '') return false;
    return !(Array.isArray(value) && value.length === 0);
  });
}

/**
 * RESOURCE_NOT_FOUND lets the delete through, so "could not read" must throw or return undefined,
 * never "gone".
 */
export async function automatedBackupResourceId(
  this: RDSProvider,
  arn: string,
  expectedRegion: string
): Promise<string | ResourceNotFound | undefined> {
  if (!isAutomatedBackupsArn(arn)) return undefined;
  const arnRegion = arn.split(':')[3];
  if (arnRegion !== '' && arnRegion !== expectedRegion) return undefined;
  if ((await this.getClient().config.region()) !== expectedRegion) return undefined;
  let backups: DBInstanceAutomatedBackup[] | undefined;
  try {
    const response = await this.getClient().send(
      new DescribeDBInstanceAutomatedBackupsCommand({ DBInstanceAutomatedBackupsArn: arn })
    );
    backups = response.DBInstanceAutomatedBackups;
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === 'DBInstanceAutomatedBackupNotFoundFault') {
      return RESOURCE_NOT_FOUND;
    }
    throw error;
  }
  if (backups === undefined || backups.length === 0) return RESOURCE_NOT_FOUND;
  const id = backups[0]?.DbiResourceId;
  return typeof id === 'string' && id !== '' ? id : undefined;
}

export function isAutomatedBackupsArn(value: string): boolean {
  return /^arn:[^:]+:rds:[^:]*:[^:]*:auto-backup:.+$/.test(value);
}
