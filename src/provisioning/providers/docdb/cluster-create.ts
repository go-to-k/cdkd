import type { DocDBProvider } from '../docdb-provider.js';
import {
  CreateDBClusterCommand,
  ModifyDBClusterCommand,
  DescribeDBClusterSnapshotsCommand,
  RestoreDBClusterFromSnapshotCommand,
  RestoreDBClusterToPointInTimeCommand,
  type DBCluster,
} from '@aws-sdk/client-docdb';
import {
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource } from '../../created-resource-sink.js';
import { generatedNameFor } from '../../resource-name.js';
import { sentSubnetGroupName, storedName } from '../../stored-name.js';
import { refuseRestoreFromItself } from '../../restore-source-guard.js';
import type { CreateContext, ResourceCreateResult } from '../../../types/resource.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { isDocDBNotFoundError } from '../docdb-shared.js';
import { modifyDbInstanceWhenAvailable } from '../db-instance-modify-retry.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import {
  DOCDB_DEFAULT_PORT,
  numberOrUndefined,
  docdbGlobalClusterId,
  readableGlobalClusterId,
  clusterAttributes,
  type DocDBClusterRestore,
  readDocDBClusterRestore,
  unusedRestoreKeys,
  restoreWaitMs,
  RESTORE_VALUE_REFUSALS,
  type ClusterModifyMembers,
  type DocDBRestoreFollowUp,
  docdbRestoreFollowUp,
} from './shared.js';
import { deferReadiness } from '../../deferred-readiness.js';

export interface DocDBClusterCreatePreflight {
  tags: ReturnType<typeof refuseMalformedDesiredTags>;
  logTypes: string[] | undefined;
  scaling: { MinCapacity: number; MaxCapacity: number } | null | undefined;
  managedPassword: boolean | undefined;
  password: string | undefined;
  globalClusterId: ReturnType<typeof docdbGlobalClusterId>;
  restore: DocDBClusterRestore | undefined;
  dbClusterIdentifier: string;
}

/** Must make no AWS call: a replacement runs this before deleting the old cluster. */
export function clusterCreatePreflight(
  this: DocDBProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): DocDBClusterCreatePreflight {
  const tags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  const replayingState = context?.replayingState === true;
  const origin = { stateBorne: replayingState };
  const { logTypes, scaling } = this.readClusterBlocks(
    properties,
    resourceType,
    logicalId,
    origin,
    true
  );
  const managedPassword = this.readBooleanProperty(
    'ManageMasterUserPassword',
    properties,
    resourceType,
    logicalId,
    origin
  );
  const password = this.passwordBesideManaged(
    managedPassword,
    false,
    properties['MasterUserPassword'] as string | undefined,
    resourceType,
    logicalId,
    origin
  );
  if (!readableGlobalClusterId(properties['GlobalClusterIdentifier'])) {
    if (!replayingState) {
      this.refuseBlock(
        logicalId,
        resourceType,
        undefined,
        'GlobalClusterIdentifier is not a string'
      );
    }
    this.logger.warn(
      safeMsg`${logicalId} (${resourceType}): the recorded GlobalClusterIdentifier is unusable, so it is not sent.`
    );
  }
  const globalClusterId = docdbGlobalClusterId(properties['GlobalClusterIdentifier']);
  const restore = readDocDBClusterRestore(properties, resourceType, logicalId);
  const dbClusterIdentifier = storedName(
    'AWS::DocDB::DBCluster',
    (properties['DBClusterIdentifier'] as string | undefined) ||
      generatedNameFor('AWS::DocDB::DBCluster', logicalId)
  );
  // ARNs are skipped: no account is known here, and AWS answers a self-restore by ARN with
  // AlreadyExists.
  if (!String(properties['SourceDBClusterIdentifier']).startsWith('arn:')) {
    refuseRestoreFromItself(resourceType, properties, dbClusterIdentifier, logicalId, {
      region: this.providerRegion,
    });
  }
  return {
    tags,
    logTypes,
    scaling,
    managedPassword,
    password,
    globalClusterId,
    restore,
    dbClusterIdentifier,
  };
}

export async function createDBCluster(
  this: DocDBProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  mask: ((text: string) => string) | undefined,
  replayingState: boolean
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating DocDB DBCluster ${logicalId}`);
  const {
    tags,
    logTypes,
    scaling,
    managedPassword,
    password,
    globalClusterId,
    restore,
    dbClusterIdentifier,
  } = clusterCreatePreflight.call(this, logicalId, resourceType, properties, { replayingState });
  const unused = unusedRestoreKeys(properties, restore);
  if (unused.length > 0) {
    const call =
      restore === undefined
        ? 'create'
        : restore.kind === 'snapshot'
          ? 'snapshot restore'
          : 'point-in-time restore';
    this.logger.warn(
      safeMsg`${logicalId} (${resourceType}): this ${call} does not use ${unused.join(', ')}, as in CloudFormation.`
    );
  }

  const port = properties['Port'] != null ? Number(properties['Port']) : undefined;
  const kmsKeyId = properties['KmsKeyId'] as string | undefined;
  const sharedInput = {
    DBClusterIdentifier: dbClusterIdentifier,
    VpcSecurityGroupIds: properties['VpcSecurityGroupIds'] as string[] | undefined,
    DBSubnetGroupName: sentSubnetGroupName(
      'AWS::DocDB::DBSubnetGroup',
      properties['DBSubnetGroupName']
    ),
    KmsKeyId: kmsKeyId,
    DeletionProtection: properties['DeletionProtection'] as boolean | undefined,
    CopyTagsToSnapshot: properties['CopyTagsToSnapshot'] as boolean | undefined,
    NetworkType: properties['NetworkType'] as string | undefined,
    StorageType: properties['StorageType'] as string | undefined,
    ...(logTypes !== undefined && logTypes.length > 0 && { EnableCloudwatchLogsExports: logTypes }),
    ...(scaling != null && { ServerlessV2ScalingConfiguration: scaling }),
    ...(tags.length > 0 && { Tags: tags }),
  };
  // A restore takes the type's default port, not the source's, which AWS would default to.
  const restorePort = port ?? DOCDB_DEFAULT_PORT;
  if (restore !== undefined) {
    await this.refuseUnencryptedRestoreSource(properties, restore, resourceType, logicalId, mask);
  }

  let clusterCreated = false;
  let createdResourceId: string | undefined;
  try {
    const response = await (restore === undefined
      ? this.getCreateClient().send(
          new CreateDBClusterCommand({
            ...sharedInput,
            Engine: 'docdb',
            EngineVersion: properties['EngineVersion'] as string | undefined,
            MasterUsername: properties['MasterUsername'] as string | undefined,
            MasterUserPassword: password,
            Port: port,
            StorageEncrypted: properties['StorageEncrypted'] as boolean | undefined,
            BackupRetentionPeriod: numberOrUndefined(properties['BackupRetentionPeriod']),
            PreferredBackupWindow: properties['PreferredBackupWindow'] as string | undefined,
            PreferredMaintenanceWindow: properties['PreferredMaintenanceWindow'] as
              | string
              | undefined,
            DBClusterParameterGroupName: properties['DBClusterParameterGroupName'] as
              | string
              | undefined,
            AvailabilityZones: properties['AvailabilityZones'] as string[] | undefined,
            ManageMasterUserPassword: managedPassword,
            MasterUserSecretKmsKeyId: properties['MasterUserSecretKmsKeyId'] as string | undefined,
            ...(globalClusterId !== undefined && { GlobalClusterIdentifier: globalClusterId }),
          })
        )
      : restore.kind === 'snapshot'
        ? this.getCreateClient().send(
            new RestoreDBClusterFromSnapshotCommand({
              ...sharedInput,
              SnapshotIdentifier: restore.snapshotIdentifier,
              Engine: 'docdb',
              EngineVersion: properties['EngineVersion'] as string | undefined,
              Port: restorePort,
              AvailabilityZones: properties['AvailabilityZones'] as string[] | undefined,
            })
          )
        : this.getCreateClient().send(
            new RestoreDBClusterToPointInTimeCommand({
              ...sharedInput,
              SourceDBClusterIdentifier: restore.sourceDBClusterIdentifier,
              RestoreType: properties['RestoreType'] as string | undefined,
              ...(restore.restoreToTime !== undefined
                ? { RestoreToTime: restore.restoreToTime }
                : { UseLatestRestorableTime: true }),
              Port: restorePort,
            })
          ));
    clusterCreated = true;
    createdResourceId = response.DBCluster?.DbClusterResourceId;
    // Report before the availability wait.
    reportCreatedResource(logicalId, resourceType, dbClusterIdentifier, createdResourceId);

    const cluster = response.DBCluster;
    if (!cluster) {
      throw new Error('The create call did not return DBCluster');
    }

    this.logger.debug(`Successfully created DocDB DBCluster ${logicalId}: ${dbClusterIdentifier}`);

    const followUp =
      restore === undefined
        ? undefined
        : docdbRestoreFollowUp(properties, restore, password, managedPassword);
    const followingUp =
      followUp !== undefined && (followUp.parity !== undefined || followUp.declared.length > 0);
    if (followingUp || process.env['CDKD_NO_WAIT'] !== 'true') {
      await this.waitForClusterAvailable(
        logicalId,
        dbClusterIdentifier,
        restore === undefined ? undefined : restoreWaitMs()
      );
    } else {
      deferReadiness(logicalId, resourceType, dbClusterIdentifier, (signal) =>
        this.waitForClusterAvailable(
          logicalId,
          dbClusterIdentifier,
          restore === undefined ? undefined : restoreWaitMs(),
          signal
        )
      );
    }
    if (followUp !== undefined && followingUp) {
      await this.sendRestoreFollowUp(logicalId, resourceType, dbClusterIdentifier, followUp, mask);
    }
    if (restore !== undefined) {
      this.warnRestoredDifferences(logicalId, resourceType, properties, restore, cluster);
    }

    const described = await this.describeDBCluster(dbClusterIdentifier);

    return {
      physicalId: dbClusterIdentifier,
      attributes: clusterAttributes(described),
    };
  } catch (error) {
    const thrown =
      error instanceof ProvisioningError
        ? error
        : this.wrapCaughtError(
            mask,
            error,
            (text) =>
              new ProvisioningError(
                `Failed to create DocDB DBCluster ${logicalId}: ${text}`,
                resourceType,
                logicalId,
                dbClusterIdentifier,
                error instanceof Error ? error : undefined
              )
          );
    // Only after CreateDBCluster returned: before that the name may belong to another owner.
    if (clusterCreated) {
      markCreatedBeforeFailure(
        thrown,
        logicalId,
        resourceType,
        dbClusterIdentifier,
        createdResourceId
      );
    }
    throw thrown;
  }
}

// cfn-verdict: docdb-restore-encryption-no-key (dated in scripts/cfn-verdicts.ts, #8006)
/**
 * CloudFormation refuses `StorageEncrypted: true` with no `KmsKeyId` on an unencrypted source; AWS
 * would restore it unencrypted.
 */
export async function refuseUnencryptedRestoreSource(
  this: DocDBProvider,
  properties: Record<string, unknown>,
  restore: DocDBClusterRestore,
  resourceType: string,
  logicalId: string,
  mask: ((text: string) => string) | undefined
): Promise<void> {
  if (coerceCfnBoolean(properties['StorageEncrypted']) !== true) return;
  if (properties['KmsKeyId'] != null && properties['KmsKeyId'] !== '') return;
  let encrypted: boolean | undefined;
  try {
    if (restore.kind === 'snapshot') {
      const response = await this.getClient().send(
        new DescribeDBClusterSnapshotsCommand({
          DBClusterSnapshotIdentifier: restore.snapshotIdentifier,
          IncludeShared: true,
          IncludePublic: true,
        })
      );
      const snapshot = response.DBClusterSnapshots?.[0];
      if (snapshot === undefined) return;
      encrypted = snapshot.StorageEncrypted;
    } else {
      const source = await this.describeDBCluster(restore.sourceDBClusterIdentifier);
      if (source === undefined) return;
      encrypted = source.StorageEncrypted;
    }
  } catch (error) {
    const fault =
      restore.kind === 'snapshot' ? 'DBClusterSnapshotNotFoundFault' : 'DBClusterNotFoundFault';
    if (isDocDBNotFoundError(error, fault)) return;
    throw this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create DocDB DBCluster ${logicalId}: reading whether the restore source is encrypted failed, so nothing was changed: ${text}`,
          resourceType,
          logicalId,
          undefined,
          error instanceof Error ? error : undefined
        )
    );
  }
  if (encrypted === true) return;
  throw markNonRetryable(
    new ProvisioningError(
      safeMsg`DocDB DBCluster ${logicalId}: StorageEncrypted is true, but the restore source does not read as encrypted and no KmsKeyId is set. Set KmsKeyId (alias/aws/rds is the default key), as CloudFormation requires; nothing was changed.`,
      resourceType,
      logicalId
    )
  );
}

/**
 * AWS error text can echo a value, even the master password: name keys only and keep the masked
 * reason at debug.
 */
export async function sendRestoreFollowUp(
  this: DocDBProvider,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  followUp: DocDBRestoreFollowUp,
  mask: ((text: string) => string) | undefined
): Promise<void> {
  const send = (members: ClusterModifyMembers): Promise<void> =>
    modifyDbInstanceWhenAvailable({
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
      label: 'DocDB DBCluster',
      subject: 'cluster',
      logicalId,
      onInterrupt: 'ends-on-interrupt',
      remainingMs: enclosingDeadlineRemainingMs(),
    });
  if (followUp.parity !== undefined) await send(followUp.parity);
  const refused = async (members: ClusterModifyMembers): Promise<boolean> => {
    try {
      await send(members);
      return false;
    } catch (error) {
      if (error instanceof Error && RESTORE_VALUE_REFUSALS.has(error.name)) {
        this.logger.debug(
          safeMsg`${error.name} after restoring ${logicalId}: ${maskerOrIdentity(mask)(error.message)}`
        );
        return true;
      }
      throw error;
    }
  };
  const { declared } = followUp;
  if (declared.length > 0 && (await refused(Object.assign({}, ...declared) as object))) {
    // AWS refuses a call whole: send one group at a time to find what it refused.
    const keys: string[] = [];
    for (const group of declared) {
      throwIfDeadlineExpired();
      if (declared.length === 1 || (await refused(group))) {
        keys.push(
          ...Object.keys(group).filter(
            (key) => group[key as keyof ClusterModifyMembers] !== undefined
          )
        );
      }
    }
    if (keys.length > 0) {
      this.logger.warn(
        safeMsg`${logicalId} (${resourceType}): AWS refused ${keys.join(', ')} after the restore, so the cluster keeps its restored values. The record holds the declared ones, so drift does not report the difference. An update sends a declared BackupRetentionPeriod or window again; the password settings only once the template changes them.`
      );
    }
  }
  if (process.env['CDKD_NO_WAIT'] !== 'true') {
    await this.waitForClusterAvailable(logicalId, physicalId, restoreWaitMs());
  } else {
    deferReadiness(logicalId, resourceType, physicalId, (signal) =>
      this.waitForClusterAvailable(logicalId, physicalId, restoreWaitMs(), signal)
    );
  }
}

export function warnRestoredDifferences(
  this: DocDBProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  restore: DocDBClusterRestore,
  cluster: DBCluster
): void {
  const differs = (key: string, live: string | undefined): boolean =>
    properties[key] != null && live !== undefined && String(properties[key]) !== live;
  const keys = [
    ...(differs('MasterUsername', cluster.MasterUsername) ? ['MasterUsername'] : []),
    ...(restore.kind === 'point-in-time' && differs('EngineVersion', cluster.EngineVersion)
      ? ['EngineVersion']
      : []),
  ];
  if (keys.length === 0) return;
  this.logger.warn(
    safeMsg`${logicalId} (${resourceType}): the restored cluster keeps its source's ${keys.join(', ')}, not the template's, as in CloudFormation: a restore does not set ${keys.length === 1 ? 'it' : 'them'}. cdkd drift does not report the difference: its baseline is the readback taken at deploy.`
  );
}
