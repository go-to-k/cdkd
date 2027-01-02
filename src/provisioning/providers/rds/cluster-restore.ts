import { sentSubnetGroupName } from '../../stored-name.js';
import {
  DescribeDBClusterAutomatedBackupsCommand,
  DescribeDBClusterSnapshotsCommand,
  DescribeDBClustersCommand,
  ModifyDBClusterCommand,
  RestoreDBClusterFromSnapshotCommand,
  RestoreDBClusterToPointInTimeCommand,
  type DBCluster,
  type DBClusterAutomatedBackup,
  type ModifyDBClusterCommandInput,
  type RestoreDBClusterFromSnapshotCommandInput,
  type RestoreDBClusterToPointInTimeCommandInput,
  type Tag,
} from '@aws-sdk/client-rds';
import { enclosingDeadlineRemainingMs } from '../../../deployment/resource-deadline.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { acceptedCreateOnlyDropsOf } from '../../../types/state.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import { modifyDbInstanceWhenAvailable } from '../db-instance-modify-retry.js';
import type { RDSProvider } from '../rds-provider.js';
import {
  type ServerlessV2ScalingProps,
  serverlessV2ScalingToSend,
  clusterCreateBackfillMembers,
  clusterCreateMultiAzMembers,
  clusterCreateScalarMembers,
  clusterSizeValue,
} from './cluster-members.js';
import { engineLifecycleSupportOf } from './instance-members.js';
import { clusterNetworkingCreateMembers } from './cluster-networking.js';
import { awsErrorName } from './shared.js';
import { parseZonedTimestamp } from './zoned-timestamp.js';

export interface ClusterPointInTimeRestore {
  kind: 'point-in-time';
  source: { by: 'identifier' | 'resource-id'; value: string };
  restoreToTime: Date | undefined;
  useLatestRestorableTime: boolean | undefined;
  restoreType: string | undefined;
}

export interface ClusterSnapshotRestore {
  kind: 'snapshot';
  snapshotIdentifier: string;
}

export type ClusterRestore = ClusterPointInTimeRestore | ClusterSnapshotRestore;

export function restoreCallName(restore: ClusterRestore | undefined): string {
  if (restore === undefined) return 'CreateDBCluster';
  return restore.kind === 'snapshot'
    ? 'RestoreDBClusterFromSnapshot'
    : 'RestoreDBClusterToPointInTime';
}

export { parseZonedTimestamp } from './zoned-timestamp.js';

// cfn-verdict: rds-cluster-restore-shape (dated in scripts/cfn-verdicts.ts, #8006)
/**
 * Refusals apply on state replay too: falling through would create an EMPTY cluster where a
 * restore was meant.
 */
export function readClusterRestore(
  properties: Record<string, unknown>,
  resourceType: string,
  logicalId: string
): ClusterRestore | undefined {
  const refuse = (reason: string): never => {
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`${resourceType} ${logicalId}: ${reason}, as CloudFormation requires; nothing was changed.`,
        resourceType,
        logicalId
      )
    );
  };
  const declaredTime = properties['RestoreToTime'];
  let restoreToTime: Date | undefined;
  if (declaredTime != null && !(typeof declaredTime === 'string' && declaredTime.trim() === '')) {
    restoreToTime =
      typeof declaredTime === 'string' ? parseZonedTimestamp(declaredTime) : undefined;
    if (restoreToTime === undefined) {
      return refuse(
        'RestoreToTime must be an ISO 8601 timestamp with a time zone, such as 2026-01-01T00:00:00Z'
      );
    }
  }
  const declaredLatest = properties['UseLatestRestorableTime'];
  const useLatestRestorableTime =
    declaredLatest == null ? undefined : coerceCfnBoolean(declaredLatest);
  if (declaredLatest != null && useLatestRestorableTime === undefined) {
    return refuse('UseLatestRestorableTime must be true or false');
  }
  const stringKey = (key: string): string | undefined => {
    const value = properties[key];
    if (value == null) return undefined;
    if (typeof value !== 'string') return refuse(`${key} must be a string`);
    return value === '' ? undefined : value;
  };
  const restoreType = stringKey('RestoreType');
  const source = stringKey('SourceDBClusterIdentifier');
  const sourceResourceId = stringKey('SourceDbClusterResourceId');
  const snapshotIdentifier = stringKey('SnapshotIdentifier');
  if (source !== undefined && sourceResourceId !== undefined) {
    return refuse('set either SourceDBClusterIdentifier or SourceDbClusterResourceId, not both');
  }
  if (source === undefined && sourceResourceId === undefined) {
    return snapshotIdentifier === undefined ? undefined : { kind: 'snapshot', snapshotIdentifier };
  }
  return {
    kind: 'point-in-time',
    source:
      source !== undefined
        ? { by: 'identifier', value: source }
        : { by: 'resource-id', value: sourceResourceId as string },
    restoreToTime: useLatestRestorableTime === true ? undefined : restoreToTime,
    useLatestRestorableTime,
    restoreType,
  };
}

const RESTORE_SOURCE_KEYS = [
  'SourceDBClusterIdentifier',
  'SourceDbClusterResourceId',
  'SnapshotIdentifier',
] as const;

export function recordedCreateOnlyDropsOf(
  context: { recordedCreateOnlyDrops?: unknown } | undefined
): ReadonlySet<string> {
  return acceptedCreateOnlyDropsOf({ acceptedCreateOnlyDrops: context?.recordedCreateOnlyDrops });
}

/**
 * A restored record still carries unapplied create-only keys. A source key in acceptedDrops was
 * never sent, so it marks no restore.
 */
export function isRestoredRecord(
  properties: Record<string, unknown> | undefined,
  acceptedDrops: ReadonlySet<string>
): boolean {
  return RESTORE_SOURCE_KEYS.some((key) => {
    if (acceptedDrops.has(key)) return false;
    const source = properties?.[key];
    return typeof source === 'string' && source !== '';
  });
}

export function unusedRestoreKeys(
  properties: Record<string, unknown>,
  restore: ClusterRestore | undefined
): string[] {
  const pointInTimeKeys = ['RestoreType', 'RestoreToTime', 'UseLatestRestorableTime'];
  const restoreUnused = [
    'GlobalClusterIdentifier',
    'WithExpressConfiguration',
    'ClusterScalabilityType',
    'MasterUserAuthenticationType',
    'ReplicationSourceIdentifier',
  ];
  const keys =
    restore === undefined
      ? pointInTimeKeys
      : restore.kind === 'snapshot'
        ? [...restoreUnused, ...pointInTimeKeys]
        : [
            'AvailabilityZones',
            ...restoreUnused,
            'SnapshotIdentifier',
            ...(restore.useLatestRestorableTime === true ? ['RestoreToTime'] : []),
          ];
  return keys.filter((key) => {
    const value = properties[key];
    if (value == null || value === '' || value === false || value === 'false') return false;
    return !(Array.isArray(value) && value.length === 0);
  });
}

export function restoredDifferences(
  properties: Record<string, unknown>,
  cluster: DBCluster,
  restore: ClusterRestore
): string[] {
  const pairs: Array<[string, string | undefined]> =
    restore.kind === 'snapshot'
      ? [['MasterUsername', cluster.MasterUsername]]
      : [
          ['Engine', cluster.Engine],
          ['EngineVersion', cluster.EngineVersion],
          ['EngineMode', cluster.EngineMode],
          ['MasterUsername', cluster.MasterUsername],
          ['DatabaseName', cluster.DatabaseName],
        ];
  return pairs
    .filter(([key, live]) => {
      const declared = properties[key];
      const text =
        typeof declared === 'string' || typeof declared === 'number' ? String(declared) : '';
      return text !== '' && live !== undefined && text !== live;
    })
    .map(([key]) => key);
}

const ARN_IDENTIFIER_REFUSALS: ReadonlySet<string> = new Set([
  'InvalidParameterValue',
  'InvalidParameterCombination',
]);

/**
 * A cross-account ARN is not found by name; it must be looked up among clusters shared with the
 * account.
 */
export async function readRestoreSource(
  this: RDSProvider,
  source: string,
  resourceType: string,
  logicalId: string,
  mask: ((text: string) => string) | undefined
): Promise<DBCluster> {
  const wrapSourceReadError = (error: unknown): ProvisioningError =>
    this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create DBCluster ${logicalId}: reading the restore source failed, so nothing was changed: ${text}`,
          resourceType,
          logicalId,
          undefined,
          error instanceof Error ? error : undefined
        )
    );
  let found: DBCluster | undefined;
  try {
    const response = await this.getClient().send(
      new DescribeDBClustersCommand({ DBClusterIdentifier: source })
    );
    found = response.DBClusters?.[0];
  } catch (error) {
    const crossAccountRefusal =
      source.startsWith('arn:') &&
      error instanceof Error &&
      ARN_IDENTIFIER_REFUSALS.has(error.name);
    if (!crossAccountRefusal && !this.isNotFoundError(error, 'DBClusterNotFoundFault')) {
      throw wrapSourceReadError(error);
    }
  }
  if (found === undefined && source.startsWith('arn:')) {
    try {
      let marker: string | undefined;
      do {
        const page = await this.getClient().send(
          new DescribeDBClustersCommand({ IncludeShared: true, Marker: marker })
        );
        found = page.DBClusters?.find(
          (cluster) => (cluster.DBClusterArn ?? '').toLowerCase() === source.toLowerCase()
        );
        marker = page.Marker;
      } while (found === undefined && marker !== undefined && marker !== '');
    } catch (error) {
      throw wrapSourceReadError(error);
    }
  }
  if (found !== undefined) return found;
  throw markNonRetryable(
    new ProvisioningError(
      safeMsg`${resourceType} ${logicalId}: SourceDBClusterIdentifier ${source} does not name a DB cluster this account can read, so there is nothing to restore; nothing was changed.`,
      resourceType,
      logicalId
    )
  );
}

export function isLimitlessEngineVersion(engineVersion: string | undefined): boolean {
  return (engineVersion ?? '').split('-')[1] === 'limitless';
}

export interface RestoreBackupSource {
  StorageEncrypted?: boolean | undefined;
  limitless: boolean;
}

export async function readRestoreBackup(
  this: RDSProvider,
  resourceId: string,
  resourceType: string,
  logicalId: string,
  mask: ((text: string) => string) | undefined
): Promise<RestoreBackupSource> {
  const refuse = (reason: string): never => {
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`${resourceType} ${logicalId}: ${reason}; nothing was changed.`,
        resourceType,
        logicalId
      )
    );
  };
  let backup: DBClusterAutomatedBackup | undefined;
  try {
    const response = await this.getClient().send(
      new DescribeDBClusterAutomatedBackupsCommand({
        DbClusterResourceId: resourceId,
      })
    );
    backup = response.DBClusterAutomatedBackups?.[0];
  } catch (error) {
    if (!this.isNotFoundError(error, 'DBClusterAutomatedBackupNotFoundFault')) {
      throw this.wrapCaughtError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create DBCluster ${logicalId}: reading the restore source's automated backups failed, so nothing was changed: ${text}`,
            resourceType,
            logicalId,
            undefined,
            error instanceof Error ? error : undefined
          )
      );
    }
  }
  if (backup === undefined) {
    return refuse(
      `SourceDbClusterResourceId ${resourceId} does not name a DB cluster or retained automated backup this account can read, so there is nothing to restore`
    );
  }
  const limitless = isLimitlessEngineVersion(backup.EngineVersion);
  if (limitless && backup.Status === 'retained') {
    refuse(
      "SourceDbClusterResourceId names a retained automated backup of an Aurora Limitless Database cluster, which can't be restored (automated backup retention isn't supported with Aurora Limitless Database clusters; restore from a manual snapshot instead), as CloudFormation requires"
    );
  }
  return { StorageEncrypted: backup.StorageEncrypted, limitless };
}

const ACCESS_DENIED_CODES: ReadonlySet<string> = new Set([
  'AccessDenied',
  'AccessDeniedException',
  'NotAuthorized',
  'UnauthorizedOperation',
]);

export interface RestoreSnapshotSource {
  limitless: boolean;
  storageEncrypted: boolean | undefined;
}

const UNREAD_SNAPSHOT: RestoreSnapshotSource = { limitless: false, storageEncrypted: undefined };

export function snapshotRestoreStaysUnencrypted(
  properties: Record<string, unknown>,
  source: RestoreSnapshotSource
): boolean {
  const kmsKeyId = properties['KmsKeyId'];
  const hasKey = typeof kmsKeyId === 'string' ? kmsKeyId !== '' : kmsKeyId != null;
  return (
    source.storageEncrypted === false &&
    coerceCfnBoolean(properties['StorageEncrypted']) === true &&
    !hasKey
  );
}

export async function readRestoreSnapshot(
  this: RDSProvider,
  snapshotIdentifier: string,
  resourceType: string,
  logicalId: string,
  mask: ((text: string) => string) | undefined,
  restoresFromIt = true
): Promise<RestoreSnapshotSource> {
  if (/^arn:[^:]*:rds:[^:]*:[^:]*:snapshot[:/]/.test(snapshotIdentifier)) return UNREAD_SNAPSHOT;
  let found = false;
  let engineVersion: string | undefined;
  let storageEncrypted: boolean | undefined;
  try {
    const response = await this.getClient().send(
      new DescribeDBClusterSnapshotsCommand({
        DBClusterSnapshotIdentifier: snapshotIdentifier,
        IncludeShared: true,
        IncludePublic: true,
      })
    );
    const snapshot = response.DBClusterSnapshots?.[0];
    found = snapshot !== undefined;
    engineVersion = snapshot?.EngineVersion;
    storageEncrypted = snapshot?.StorageEncrypted;
  } catch (error) {
    if (ACCESS_DENIED_CODES.has(awsErrorName(error))) {
      this.logger.warn(
        restoresFromIt
          ? safeMsg`DBCluster ${logicalId}: could not read the restore snapshot (${awsErrorName(error)}), so it is restored as a standard (not limitless) cluster, as in CloudFormation.`
          : safeMsg`DBCluster ${logicalId}: could not read the declared SnapshotIdentifier (${awsErrorName(error)}); the point-in-time restore goes ahead without it, as in CloudFormation.`
      );
      return UNREAD_SNAPSHOT;
    }
    if (!this.isNotFoundError(error, 'DBClusterSnapshotNotFoundFault')) {
      throw this.wrapCaughtError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create DBCluster ${logicalId}: reading the ${restoresFromIt ? 'restore snapshot' : 'declared SnapshotIdentifier'} failed, so nothing was changed: ${text}`,
            resourceType,
            logicalId,
            undefined,
            error instanceof Error ? error : undefined
          )
      );
    }
  }
  if (!found) {
    // Refused even for a point-in-time restore: CloudFormation reads a declared snapshot first.
    throw markNonRetryable(
      new ProvisioningError(
        restoresFromIt
          ? safeMsg`${resourceType} ${logicalId}: SnapshotIdentifier ${snapshotIdentifier} does not name a DB cluster snapshot this account can read, so there is nothing to restore; nothing was changed.`
          : safeMsg`${resourceType} ${logicalId}: SnapshotIdentifier ${snapshotIdentifier} does not name a DB cluster snapshot this account can read. The point-in-time restore does not use it, but CloudFormation reads a declared snapshot first and fails the create, so nothing was changed; remove SnapshotIdentifier or name a readable snapshot.`,
        resourceType,
        logicalId
      )
    );
  }
  return { limitless: isLimitlessEngineVersion(engineVersion), storageEncrypted };
}

export function refuseRestoreEncryption(
  properties: Record<string, unknown>,
  source: { StorageEncrypted?: boolean | undefined },
  resourceType: string,
  logicalId: string
): void {
  const desired = coerceCfnBoolean(properties['StorageEncrypted']);
  const kmsKeyId = properties['KmsKeyId'];
  const hasKey = typeof kmsKeyId === 'string' ? kmsKeyId !== '' : kmsKeyId != null;
  const refuse = (reason: string): never => {
    throw markNonRetryable(
      new ProvisioningError(
        `${resourceType} ${logicalId}: ${reason} Nothing was changed.`,
        resourceType,
        logicalId
      )
    );
  };
  if (source.StorageEncrypted === false && desired === true && !hasKey) {
    refuse(
      "StorageEncrypted is true but the restore source is not encrypted and no KmsKeyId is set: you can't create an encrypted DB cluster from an unencrypted source without a KMS key. Set KmsKeyId (alias/aws/rds is the default key), as CloudFormation requires."
    );
  }
  if (source.StorageEncrypted === true && desired === false) {
    refuse(
      'StorageEncrypted is false but the restore source is encrypted: a restore of an encrypted source is encrypted. Set StorageEncrypted to true or remove it, as CloudFormation requires.'
    );
  }
  if (desired === false && hasKey) {
    refuse(
      'a KmsKeyId is set while StorageEncrypted is false: a restore encrypts with the key. Set StorageEncrypted to true or remove the KmsKeyId, as CloudFormation requires.'
    );
  }
}

export function isLimitlessSource(source: DBCluster): boolean {
  return source.ClusterScalabilityType === 'limitless';
}

function sharedRestoreMembers(
  properties: Record<string, unknown>,
  tags: Tag[],
  logExports: string[] | undefined
): Partial<RestoreDBClusterToPointInTimeCommandInput & RestoreDBClusterFromSnapshotCommandInput> {
  const string = (key: string): string | undefined =>
    properties[key] != null ? (properties[key] as string) : undefined;
  const scaling = properties['ServerlessV2ScalingConfiguration'] as
    | ServerlessV2ScalingProps
    | undefined;
  const multiAz = clusterCreateMultiAzMembers(properties);
  const backfill = clusterCreateBackfillMembers(properties);
  const engineLifecycleSupport = engineLifecycleSupportOf(properties);
  return {
    ...(backfill.CopyTagsToSnapshot !== undefined && {
      CopyTagsToSnapshot: backfill.CopyTagsToSnapshot,
    }),
    ...(multiAz.DBClusterInstanceClass !== undefined && {
      DBClusterInstanceClass: multiAz.DBClusterInstanceClass,
    }),
    ...(multiAz.Iops !== undefined && { Iops: multiAz.Iops }),
    ...(string('DBSubnetGroupName') !== undefined && {
      DBSubnetGroupName: sentSubnetGroupName(
        'AWS::RDS::DBSubnetGroup',
        string('DBSubnetGroupName')
      ),
    }),
    ...(logExports !== undefined &&
      logExports.length > 0 && { EnableCloudwatchLogsExports: logExports }),
    ...(string('KmsKeyId') !== undefined && { KmsKeyId: string('KmsKeyId') }),
    ...(string('NetworkType') !== undefined && { NetworkType: string('NetworkType') }),
    ...(properties['Port'] != null && { Port: Number(properties['Port']) }),
    ...(properties['PubliclyAccessible'] != null && {
      PubliclyAccessible: properties['PubliclyAccessible'] as boolean,
    }),
    ...(scaling != null && {
      ServerlessV2ScalingConfiguration: serverlessV2ScalingToSend(scaling),
    }),
    ...(backfill.StorageType !== undefined && { StorageType: backfill.StorageType }),
    ...(properties['VpcSecurityGroupIds'] != null && {
      VpcSecurityGroupIds: properties['VpcSecurityGroupIds'] as string[],
    }),
    ...(engineLifecycleSupport !== undefined && { EngineLifecycleSupport: engineLifecycleSupport }),
    ...clusterNetworkingCreateMembers(properties),
    ...(tags.length > 0 && { Tags: tags }),
  };
}

function limitlessRestoreMembers(
  properties: Record<string, unknown>
): Pick<
  RestoreDBClusterToPointInTimeCommandInput,
  | 'MonitoringRoleArn'
  | 'MonitoringInterval'
  | 'EnablePerformanceInsights'
  | 'PerformanceInsightsRetentionPeriod'
  | 'PerformanceInsightsKMSKeyId'
> {
  const scalars = clusterCreateScalarMembers(properties);
  return {
    ...(properties['MonitoringRoleArn'] != null && {
      MonitoringRoleArn: properties['MonitoringRoleArn'] as string,
    }),
    ...(properties['MonitoringInterval'] != null && {
      MonitoringInterval: Number(properties['MonitoringInterval']),
    }),
    ...(scalars.EnablePerformanceInsights !== undefined && {
      EnablePerformanceInsights: scalars.EnablePerformanceInsights,
    }),
    ...(scalars.PerformanceInsightsRetentionPeriod !== undefined && {
      PerformanceInsightsRetentionPeriod: scalars.PerformanceInsightsRetentionPeriod,
    }),
    ...(scalars.PerformanceInsightsKMSKeyId !== undefined && {
      PerformanceInsightsKMSKeyId: scalars.PerformanceInsightsKMSKeyId,
    }),
  };
}

function definedMembers<T extends object>(members: T): T {
  return Object.fromEntries(
    Object.entries(members).filter(([, value]) => value !== undefined)
  ) as T;
}

export function pointInTimeRestoreInput(
  properties: Record<string, unknown>,
  restore: ClusterPointInTimeRestore,
  dbClusterIdentifier: string,
  tags: Tag[],
  logExports: string[] | undefined,
  limitless: boolean
): RestoreDBClusterToPointInTimeCommandInput {
  return definedMembers({
    ...sharedRestoreMembers(properties, tags, logExports),
    DBClusterIdentifier: dbClusterIdentifier,
    ...(restore.source.by === 'identifier'
      ? { SourceDBClusterIdentifier: restore.source.value }
      : { SourceDbClusterResourceId: restore.source.value }),
    RestoreType: restore.restoreType,
    UseLatestRestorableTime: restore.useLatestRestorableTime,
    RestoreToTime: restore.restoreToTime,
    ...(limitless && limitlessRestoreMembers(properties)),
  });
}

export function snapshotRestoreInput(
  properties: Record<string, unknown>,
  restore: ClusterSnapshotRestore,
  dbClusterIdentifier: string,
  tags: Tag[],
  logExports: string[] | undefined,
  availabilityZones: string[] | undefined,
  limitless: boolean
): RestoreDBClusterFromSnapshotCommandInput {
  const string = (key: string): string | undefined =>
    properties[key] != null ? (properties[key] as string) : undefined;
  const boolean = (key: string): boolean | undefined =>
    properties[key] != null ? (properties[key] as boolean) : undefined;
  return definedMembers({
    ...sharedRestoreMembers(properties, tags, logExports),
    DBClusterIdentifier: dbClusterIdentifier,
    SnapshotIdentifier: restore.snapshotIdentifier,
    Engine: string('Engine'),
    EngineVersion: string('EngineVersion'),
    EngineMode: string('EngineMode'),
    DatabaseName: string('DatabaseName'),
    DBClusterParameterGroupName:
      clusterCreateBackfillMembers(properties).DBClusterParameterGroupName,
    DeletionProtection: boolean('DeletionProtection'),
    EnableIAMDatabaseAuthentication: boolean('EnableIAMDatabaseAuthentication'),
    BacktrackWindow: clusterCreateScalarMembers(properties).BacktrackWindow,
    ...(availabilityZones !== undefined &&
      availabilityZones.length > 0 && { AvailabilityZones: availabilityZones }),
    ...(limitless && limitlessRestoreMembers(properties)),
  });
}

export interface ClusterRestoreCall {
  dbClusterIdentifier: string;
  tags: Tag[];
  logExports: string[] | undefined;
  availabilityZones: string[] | undefined;
  limitless: boolean;
}

export async function sendClusterRestore(
  this: RDSProvider,
  properties: Record<string, unknown>,
  restore: ClusterRestore,
  call: ClusterRestoreCall
): Promise<{ DBCluster?: DBCluster | undefined }> {
  const { dbClusterIdentifier, tags, logExports, availabilityZones, limitless } = call;
  return restore.kind === 'snapshot'
    ? this.getCreateClient().send(
        new RestoreDBClusterFromSnapshotCommand(
          snapshotRestoreInput(
            properties,
            restore,
            dbClusterIdentifier,
            tags,
            logExports,
            availabilityZones,
            limitless
          )
        )
      )
    : this.getCreateClient().send(
        new RestoreDBClusterToPointInTimeCommand(
          pointInTimeRestoreInput(
            properties,
            restore,
            dbClusterIdentifier,
            tags,
            logExports,
            limitless
          )
        )
      );
}

export type ClusterRestoreFollowUp = Omit<ModifyDBClusterCommandInput, 'DBClusterIdentifier'>;

const DEFAULT_BACKUP_RETENTION_PERIOD = 1;

export function restoreFollowUp(
  properties: Record<string, unknown>,
  logExports: string[] | undefined,
  limitless: boolean
): ClusterRestoreFollowUp {
  const multiAz = clusterCreateMultiAzMembers(properties);
  const backfill = clusterCreateBackfillMembers(properties);
  const {
    EngineLifecycleSupport: _lifecycle,
    MasterUserAuthenticationType: _authentication,
    BacktrackWindow: backtrackWindow,
    ...scalars
  } = clusterCreateScalarMembers(properties);
  const serverlessV1 = properties['EngineMode'] === 'serverless';
  const managed = coerceCfnBoolean(properties['ManageMasterUserPassword']) === true;
  const masterUserSecret = properties['MasterUserSecret'] as { KmsKeyId?: string } | undefined;
  const allocatedStorage = clusterSizeValue(properties['AllocatedStorage']);
  const members: ClusterRestoreFollowUp = {
    ...scalars,
    BackupRetentionPeriod:
      properties['BackupRetentionPeriod'] != null
        ? Number(properties['BackupRetentionPeriod'])
        : DEFAULT_BACKUP_RETENTION_PERIOD,
    ...(logExports !== undefined &&
      logExports.length > 0 && {
        CloudwatchLogsExportConfiguration: { EnableLogTypes: logExports },
      }),
    ...backfill,
    ...(multiAz.DBClusterInstanceClass !== undefined && {
      DBClusterInstanceClass: multiAz.DBClusterInstanceClass,
    }),
    ...(multiAz.Iops !== undefined && { Iops: multiAz.Iops }),
    ...(properties['DeletionProtection'] != null && {
      DeletionProtection: properties['DeletionProtection'] as boolean,
    }),
    ...(properties['MasterUserPassword'] != null && {
      MasterUserPassword: properties['MasterUserPassword'] as string,
    }),
    ...(properties['MonitoringInterval'] != null && {
      MonitoringInterval: Number(properties['MonitoringInterval']),
    }),
    ...(properties['MonitoringRoleArn'] != null && {
      MonitoringRoleArn: properties['MonitoringRoleArn'] as string,
    }),
    ...(serverlessV1
      ? properties['EnableHttpEndpoint'] != null && {
          EnableHttpEndpoint: coerceCfnBoolean(properties['EnableHttpEndpoint']),
        }
      : {
          ...(typeof allocatedStorage === 'number' && { AllocatedStorage: allocatedStorage }),
          ...(backtrackWindow !== undefined && { BacktrackWindow: backtrackWindow }),
          ...(properties['EnableIAMDatabaseAuthentication'] != null && {
            EnableIAMDatabaseAuthentication: properties[
              'EnableIAMDatabaseAuthentication'
            ] as boolean,
          }),
        }),
    ...(managed && {
      ManageMasterUserPassword: true,
      ...(masterUserSecret?.KmsKeyId !== undefined && {
        MasterUserSecretKmsKeyId: masterUserSecret.KmsKeyId,
      }),
    }),
  };
  if (serverlessV1) delete members.PreferredBackupWindow;
  if (limitless) {
    delete members.StorageType;
    delete members.EnablePerformanceInsights;
    delete members.PerformanceInsightsKMSKeyId;
    delete members.CloudwatchLogsExportConfiguration;
  }
  return members;
}

export function restoreWaitMs(): number {
  const remaining = enclosingDeadlineRemainingMs() - 30_000;
  return Number.isFinite(remaining) ? Math.max(1_800_000, remaining) : 1_800_000;
}

export async function sendRestoreFollowUp(
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  members: ClusterRestoreFollowUp
): Promise<void> {
  await modifyDbInstanceWhenAvailable({
    send: () =>
      this.getClient().send(
        new ModifyDBClusterCommand({
          DBClusterIdentifier: physicalId,
          ...members,
          ApplyImmediately: true,
        })
      ),
    readStatus: async () => (await this.describeDBCluster(physicalId))?.Status,
    sleep: (ms) => this.sleep(ms),
    logger: this.logger,
    label: 'DBCluster',
    subject: 'cluster',
    action: 'create',
    logicalId,
    onInterrupt: 'ends-on-interrupt',
    remainingMs: enclosingDeadlineRemainingMs(),
  });
}
