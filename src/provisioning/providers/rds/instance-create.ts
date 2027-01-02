import {
  CreateDBInstanceCommand,
  CreateDBInstanceReadReplicaCommand,
  ModifyDBInstanceCommand,
  RestoreDBInstanceFromDBSnapshotCommand,
  RestoreDBInstanceToPointInTimeCommand,
  type CreateDBInstanceCommandInput,
  type DBInstance,
} from '@aws-sdk/client-rds';
import { enclosingDeadlineRemainingMs } from '../../../deployment/resource-deadline.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource } from '../../created-resource-sink.js';
import { deferReadiness } from '../../deferred-readiness.js';
import { generatedNameFor } from '../../resource-name.js';
import { storedName } from '../../stored-name.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import type { CreateContext, ResourceCreateResult } from '../../../types/resource.js';
import { dbInstanceAttributes } from './instance-attributes.js';
import { modifyDbInstanceWhenAvailable } from '../db-instance-modify-retry.js';
import type { RDSProvider } from '../rds-provider.js';
import { applyBackupReplication } from './calls.js';
import {
  backupReplicationPlan,
  desiredLogExports,
  desiredProcessorFeatures,
  engineLifecycleSupportOf,
} from './instance-members.js';
import {
  declaredReplicaSource,
  refuseBothReplicaSources,
  refuseMalformedReplicaSource,
  refuseUnknownSourceRegion,
  replicaCreateInput,
  replicaEngine,
  replicaModifyAfterCreateInput,
  replicaNeedsModifyAfterCreate,
  replicaSourceStatus,
  type ReplicaSource,
} from './read-replica.js';
import { desiredAdditionalStorageVolumes } from './additional-storage-volumes.js';
import {
  declaredSnapshotKeys,
  followUpOnlyKeys,
  readInstanceSnapshotRestore,
  readSnapshotRestoreSource,
  snapshotRestoredDifferences,
  snapshotRestoreInput,
  unusedSnapshotRestoreKeys,
} from './instance-restore.js';
import {
  pointInTimeRestoreEngine,
  pointInTimeRestoreInput,
  readInstancePointInTimeRestore,
  unusedPointInTimeRestoreKeys,
} from './instance-pitr.js';
import { restoreWaitMs } from './cluster-restore.js';
import { refuseRestoreFromItself } from '../../restore-source-guard.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { declaredPerformanceInsightsKmsKeyId } from './performance-insights-key.js';

/** Must make no AWS call: a replacement runs this BEFORE deleting the old instance. */
export function instanceCreatePreflight(
  this: RDSProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
) {
  const replaying = context?.replayingState === true;
  const tags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  const roles = this.desiredAssociatedRoles(
    properties,
    resourceType,
    logicalId,
    undefined,
    replaying
  );
  const logExports = desiredLogExports(properties, resourceType, logicalId);
  const processor = desiredProcessorFeatures(properties, resourceType, logicalId);
  const volumes = desiredAdditionalStorageVolumes(properties, resourceType, logicalId);
  const replication = backupReplicationPlan(
    properties,
    {},
    resourceType,
    logicalId,
    undefined,
    replaying,
    (message) => this.logger.warn(message)
  );
  refuseMalformedReplicaSource(properties, resourceType, logicalId);
  // cfn-verdict: rds-instance-unknown-source-region (dated in scripts/cfn-verdicts.ts, #8006)
  refuseUnknownSourceRegion(properties, resourceType, logicalId, replaying, (message) =>
    this.logger.warn(message)
  );
  const pointInTime = readInstancePointInTimeRestore(properties, resourceType, logicalId);
  if (pointInTime === undefined) refuseBothReplicaSources(properties, resourceType, logicalId);
  const replicaSource = pointInTime === undefined ? declaredReplicaSource(properties) : undefined;
  const snapshotRestore =
    pointInTime === undefined && replicaSource === undefined
      ? readInstanceSnapshotRestore(properties, resourceType, logicalId)
      : undefined;
  const dbInstanceIdentifier = storedName(
    'AWS::RDS::DBInstance',
    (properties['DBInstanceIdentifier'] as string | undefined) ||
      generatedNameFor('AWS::RDS::DBInstance', logicalId)
  );
  if (snapshotRestore !== undefined || pointInTime !== undefined) {
    refuseRestoreFromItself(resourceType, properties, dbInstanceIdentifier, logicalId, {});
  }
  return {
    tags,
    roles,
    logExports,
    processor,
    volumes,
    replication,
    pointInTime,
    replicaSource,
    snapshotRestore,
    dbInstanceIdentifier,
  };
}

export async function createDBInstance(
  this: RDSProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  mask: ((text: string) => string) | undefined,
  replaying = false
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating DBInstance ${logicalId}`);
  const {
    tags,
    roles,
    logExports,
    processor,
    volumes,
    replication,
    pointInTime,
    replicaSource,
    snapshotRestore,
    dbInstanceIdentifier,
  } = instanceCreatePreflight.call(this, logicalId, resourceType, properties, {
    replayingState: replaying,
  });
  if (snapshotRestore === undefined && declaredSnapshotKeys(properties).length > 0) {
    this.logger.warn(
      pointInTime !== undefined
        ? safeMsg`DBInstance ${logicalId}: ${declaredSnapshotKeys(properties).join(', ')} not applied: a point-in-time key makes the create a restore to a point in time, which reads no snapshot, as in CloudFormation.`
        : safeMsg`DBInstance ${logicalId}: ${declaredSnapshotKeys(properties).join(', ')} not applied: ${replicaSource?.key ?? 'SourceDBInstanceIdentifier'} makes the instance a read replica, which restores no snapshot, as in CloudFormation.`
    );
  }

  let instanceCreated = false;
  let createdResourceId: string | undefined;
  try {
    const masterUserSecret = properties['MasterUserSecret'] as { KmsKeyId?: string } | undefined;

    const standaloneCreate = (): CreateDBInstanceCommand =>
      new CreateDBInstanceCommand({
        DBInstanceIdentifier: dbInstanceIdentifier,
        DBInstanceClass: properties['DBInstanceClass'] as string,
        Engine: properties['Engine'] as string,
        DBClusterIdentifier: properties['DBClusterIdentifier'] as string | undefined,
        DBSubnetGroupName: properties['DBSubnetGroupName'] as string | undefined,
        PubliclyAccessible: properties['PubliclyAccessible'] as boolean | undefined,
        ...(properties['AllocatedStorage'] !== undefined && {
          AllocatedStorage: Number(properties['AllocatedStorage']),
        }),
        ...(properties['MasterUsername'] !== undefined && {
          MasterUsername: properties['MasterUsername'] as string,
        }),
        ...(properties['DeletionProtection'] !== undefined && {
          DeletionProtection: properties['DeletionProtection'] as boolean,
        }),
        ...(properties['EngineVersion'] !== undefined && {
          EngineVersion: properties['EngineVersion'] as string,
        }),
        ...(properties['Port'] !== undefined && {
          Port: Number(properties['Port']),
        }),
        ...(properties['MasterUserPassword'] !== undefined && {
          MasterUserPassword: properties['MasterUserPassword'] as string,
        }),
        ...(properties['StorageEncrypted'] !== undefined && {
          StorageEncrypted: properties['StorageEncrypted'] as boolean,
        }),
        ...(properties['VPCSecurityGroups'] !== undefined && {
          VpcSecurityGroupIds: properties['VPCSecurityGroups'] as string[],
        }),
        ...(properties['KmsKeyId'] !== undefined && {
          KmsKeyId: properties['KmsKeyId'] as string,
        }),
        ...(masterUserSecret?.KmsKeyId !== undefined && {
          MasterUserSecretKmsKeyId: masterUserSecret.KmsKeyId,
        }),
        ...(properties['ManageMasterUserPassword'] !== undefined && {
          ManageMasterUserPassword: properties['ManageMasterUserPassword'] as boolean,
        }),
        ...(properties['MonitoringRoleArn'] !== undefined && {
          MonitoringRoleArn: properties['MonitoringRoleArn'] as string,
        }),
        ...(properties['MonitoringInterval'] !== undefined && {
          MonitoringInterval: Number(properties['MonitoringInterval']),
        }),
        ...(properties['EnableIAMDatabaseAuthentication'] !== undefined && {
          EnableIAMDatabaseAuthentication: properties['EnableIAMDatabaseAuthentication'] as boolean,
        }),
        ...(properties['BackupRetentionPeriod'] != null && {
          BackupRetentionPeriod: Number(properties['BackupRetentionPeriod']),
        }),
        ...(properties['PreferredBackupWindow'] != null && {
          PreferredBackupWindow: properties['PreferredBackupWindow'] as string,
        }),
        ...(properties['PreferredMaintenanceWindow'] != null && {
          PreferredMaintenanceWindow: properties['PreferredMaintenanceWindow'] as string,
        }),
        ...(properties['StorageType'] != null && {
          StorageType: properties['StorageType'] as string,
        }),
        ...(properties['Iops'] != null && { Iops: Number(properties['Iops']) }),
        ...(properties['StorageThroughput'] != null && {
          StorageThroughput: Number(properties['StorageThroughput']),
        }),
        ...(properties['MaxAllocatedStorage'] != null && {
          MaxAllocatedStorage: Number(properties['MaxAllocatedStorage']),
        }),
        ...(properties['MultiAZ'] != null && { MultiAZ: properties['MultiAZ'] as boolean }),
        ...(properties['AutoMinorVersionUpgrade'] != null && {
          AutoMinorVersionUpgrade: properties['AutoMinorVersionUpgrade'] as boolean,
        }),
        ...(properties['CopyTagsToSnapshot'] != null && {
          CopyTagsToSnapshot: properties['CopyTagsToSnapshot'] as boolean,
        }),
        ...(properties['OptionGroupName'] != null && {
          OptionGroupName: properties['OptionGroupName'] as string,
        }),
        ...(properties['CACertificateIdentifier'] != null && {
          CACertificateIdentifier: properties['CACertificateIdentifier'] as string,
        }),
        // As CloudFormation: the Performance Insights flag and key go only when enabled; the
        // retention period always does.
        ...(String(properties['EnablePerformanceInsights']) === 'true' && {
          EnablePerformanceInsights: true,
          ...(declaredPerformanceInsightsKmsKeyId(properties) !== undefined && {
            PerformanceInsightsKMSKeyId: declaredPerformanceInsightsKmsKeyId(properties),
          }),
        }),
        ...(properties['PerformanceInsightsRetentionPeriod'] != null && {
          PerformanceInsightsRetentionPeriod: Number(
            properties['PerformanceInsightsRetentionPeriod']
          ),
        }),
        ...(properties['NetworkType'] != null && {
          NetworkType: properties['NetworkType'] as string,
        }),
        ...(properties['LicenseModel'] != null && {
          LicenseModel: properties['LicenseModel'] as string,
        }),
        ...(properties['PromotionTier'] != null && {
          PromotionTier: Number(properties['PromotionTier']),
        }),
        ...(properties['DatabaseInsightsMode'] != null && {
          DatabaseInsightsMode: properties[
            'DatabaseInsightsMode'
          ] as CreateDBInstanceCommandInput['DatabaseInsightsMode'],
        }),
        ...(properties['DedicatedLogVolume'] != null && {
          DedicatedLogVolume: properties['DedicatedLogVolume'] as boolean,
        }),
        ...(engineLifecycleSupportOf(properties) !== undefined && {
          EngineLifecycleSupport: engineLifecycleSupportOf(properties),
        }),
        ...(properties['MasterUserAuthenticationType'] != null && {
          MasterUserAuthenticationType: properties[
            'MasterUserAuthenticationType'
          ] as CreateDBInstanceCommandInput['MasterUserAuthenticationType'],
        }),
        ...(properties['DBParameterGroupName'] != null && {
          DBParameterGroupName: properties['DBParameterGroupName'] as string,
        }),
        ...(logExports !== undefined &&
          logExports.length > 0 && { EnableCloudwatchLogsExports: logExports }),
        ...(properties['DBName'] != null && { DBName: properties['DBName'] as string }),
        ...(properties['AvailabilityZone'] != null && {
          AvailabilityZone: properties['AvailabilityZone'] as string,
        }),
        ...(properties['CharacterSetName'] != null && {
          CharacterSetName: properties['CharacterSetName'] as string,
        }),
        ...(properties['NcharCharacterSetName'] != null && {
          NcharCharacterSetName: properties['NcharCharacterSetName'] as string,
        }),
        ...(properties['Timezone'] != null && { Timezone: properties['Timezone'] as string }),
        ...(processor.features !== undefined && { ProcessorFeatures: processor.features }),
        ...(volumes !== undefined && { AdditionalStorageVolumes: volumes }),
        ...(tags.length > 0 && { Tags: tags }),
      });
    const replicaEngineName =
      replicaSource === undefined
        ? undefined
        : await replicaEngine.call(this, properties, replicaSource);
    const restoreSource =
      snapshotRestore === undefined
        ? undefined
        : await readSnapshotRestoreSource.call(
            this,
            properties,
            snapshotRestore,
            resourceType,
            logicalId,
            mask
          );
    const pointInTimeEngine =
      pointInTime === undefined
        ? undefined
        : await pointInTimeRestoreEngine.call(
            this,
            properties,
            pointInTime,
            resourceType,
            logicalId,
            mask
          );
    const response =
      pointInTime !== undefined
        ? await this.getCreateClient().send(
            new RestoreDBInstanceToPointInTimeCommand(
              pointInTimeRestoreInput(properties, {
                identifier: dbInstanceIdentifier,
                restore: pointInTime,
                engine: pointInTimeEngine,
                tags,
                logExports,
                processor,
              })
            )
          )
        : snapshotRestore !== undefined && restoreSource !== undefined
          ? await this.getCreateClient().send(
              new RestoreDBInstanceFromDBSnapshotCommand(
                snapshotRestoreInput(properties, {
                  identifier: dbInstanceIdentifier,
                  restore: snapshotRestore,
                  source: restoreSource,
                  tags,
                  logExports,
                  processor,
                })
              )
            )
          : replicaSource === undefined
            ? await this.getCreateClient().send(standaloneCreate())
            : await createReadReplicaWhenSourceAvailable.call(
                this,
                logicalId,
                replicaSource,
                new CreateDBInstanceReadReplicaCommand({
                  ...replicaCreateInput(properties, {
                    identifier: dbInstanceIdentifier,
                    source: replicaSource,
                    engine: replicaEngineName,
                    currentRegion: await this.getClient().config.region(),
                    tags,
                    logExports,
                  }),
                  ...(processor.features !== undefined && {
                    ProcessorFeatures: processor.features,
                  }),
                  ...(processor.useDefault !== undefined && {
                    UseDefaultProcessorFeatures: processor.useDefault,
                  }),
                  ...(volumes !== undefined && { AdditionalStorageVolumes: volumes }),
                })
              );
    instanceCreated = true;
    createdResourceId = response.DBInstance?.DbiResourceId;
    reportCreatedResource(logicalId, resourceType, dbInstanceIdentifier, createdResourceId);

    const instance = response.DBInstance;
    if (!instance) {
      throw new Error(
        `${pointInTime !== undefined ? 'RestoreDBInstanceToPointInTime' : snapshotRestore !== undefined ? 'RestoreDBInstanceFromDBSnapshot' : replicaSource === undefined ? 'CreateDBInstance' : 'CreateDBInstanceReadReplica'} did not return DBInstance`
      );
    }
    if (snapshotRestore !== undefined) {
      const unused = [
        ...unusedSnapshotRestoreKeys(properties),
        ...snapshotRestoredDifferences(properties, instance),
      ];
      if (unused.length > 0) {
        this.logger.warn(
          safeMsg`DBInstance ${logicalId}: ${unused.join(', ')} not applied: a restore from a snapshot takes them from the snapshot, as in CloudFormation.`
        );
      }
    }
    if (pointInTime !== undefined) {
      const unused = [
        ...unusedPointInTimeRestoreKeys(properties),
        ...snapshotRestoredDifferences(properties, instance),
      ];
      if (unused.length > 0) {
        this.logger.warn(
          safeMsg`DBInstance ${logicalId}: ${unused.join(', ')} not applied: a restore to a point in time takes them from its source, as in CloudFormation.`
        );
      }
    }

    this.logger.debug(`Successfully created DBInstance ${logicalId}: ${dbInstanceIdentifier}`);

    const followUpEngine = replicaEngineName ?? restoreSource?.engine ?? pointInTimeEngine;
    const restored = snapshotRestore !== undefined || pointInTime !== undefined;
    const modifyAfterCreate =
      (replicaSource !== undefined || restored) &&
      replicaNeedsModifyAfterCreate(properties, followUpEngine, instance.Engine);
    const unappliedFollowUp =
      modifyAfterCreate || (replicaSource === undefined && !restored)
        ? []
        : followUpOnlyKeys(
            properties,
            pointInTime !== undefined
              ? 'pitr'
              : snapshotRestore !== undefined
                ? 'restore'
                : 'replica'
          );
    if (unappliedFollowUp.length > 0) {
      this.logger.warn(
        safeMsg`DBInstance ${logicalId}: ${unappliedFollowUp.join(', ')} not applied: only CloudFormation's after-create ModifyDBInstance carries them, and nothing else declared calls for it, as in CloudFormation.`
      );
    }

    // Restores wait even under --no-wait: a create-first replacement may then delete the data the
    // restore is still reading.
    const waited = process.env['CDKD_NO_WAIT'] !== 'true' || modifyAfterCreate || restored;
    if (waited) {
      await this.waitForInstanceAvailable(
        logicalId,
        dbInstanceIdentifier,
        restored ? restoreWaitMs() : undefined,
        restored ? 'being restored' : undefined
      );
    } else {
      deferReadiness(logicalId, resourceType, dbInstanceIdentifier, (signal) =>
        this.waitForInstanceAvailable(logicalId, dbInstanceIdentifier, undefined, undefined, signal)
      );
    }

    if (modifyAfterCreate) {
      await modifyReplicaAfterCreate.call(
        this,
        logicalId,
        dbInstanceIdentifier,
        properties,
        followUpEngine
      );
    }

    try {
      if (roles !== 'skipped') {
        await this.applyAssociatedRoles(
          'instance',
          logicalId,
          dbInstanceIdentifier,
          roles,
          [],
          mask,
          undefined
        );
      }
      await applyBackupReplication.call(this, logicalId, dbInstanceIdentifier, replication);
    } catch (auxiliaryError) {
      markAuxiliaryFailure(auxiliaryError, logicalId);
      throw auxiliaryError;
    }

    const described = await this.describeDBInstance(dbInstanceIdentifier);

    return {
      physicalId: dbInstanceIdentifier,
      attributes: dbInstanceAttributes(described, { settled: waited }),
      ...(roles === 'skipped' && {
        effectiveProperties: Object.fromEntries(
          Object.entries(properties).filter(([key]) => key !== 'AssociatedRoles')
        ),
      }),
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
                `Failed to create DBInstance ${logicalId}: ${text}`,
                resourceType,
                logicalId,
                dbInstanceIdentifier,
                error instanceof Error ? error : undefined
              )
          );
    // Mark only after CreateDBInstance returned: before that, the name may be another owner's.
    if (instanceCreated) {
      markCreatedBeforeFailure(
        thrown,
        logicalId,
        resourceType,
        dbInstanceIdentifier,
        createdResourceId
      );
    }
    throw thrown;
  }
}

export async function modifyReplicaAfterCreate(
  this: RDSProvider,
  logicalId: string,
  dbInstanceIdentifier: string,
  properties: Record<string, unknown>,
  engine: string | undefined
): Promise<void> {
  await modifyDbInstanceWhenAvailable({
    send: () =>
      this.getClient().send(
        new ModifyDBInstanceCommand(
          replicaModifyAfterCreateInput(properties, dbInstanceIdentifier, engine)
        )
      ),
    readStatus: async () => (await this.describeDBInstance(dbInstanceIdentifier))?.DBInstanceStatus,
    sleep: (ms) => this.sleep(ms),
    logger: this.logger,
    label: 'RDS DBInstance',
    logicalId,
    onInterrupt: 'ends-on-interrupt',
    remainingMs: enclosingDeadlineRemainingMs(),
  });
  const group = properties['DBParameterGroupName'];
  if (typeof group === 'string' && group !== '') {
    await this.rebootForPendingParameterGroup(logicalId, dbInstanceIdentifier, group, false, false);
  } else if (process.env['CDKD_NO_WAIT'] !== 'true') {
    await this.waitForInstanceAvailable(
      logicalId,
      dbInstanceIdentifier,
      undefined,
      'being modified after its create'
    );
  }
}

/**
 * The source leaves available while a replica starts, so RDS refuses the next; that refusal
 * creates nothing and is safe to resend.
 */
export async function createReadReplicaWhenSourceAvailable(
  this: RDSProvider,
  logicalId: string,
  source: ReplicaSource,
  command: CreateDBInstanceReadReplicaCommand
): Promise<{ DBInstance?: DBInstance | undefined }> {
  let response: { DBInstance?: DBInstance | undefined } = {};
  await modifyDbInstanceWhenAvailable({
    send: async () => {
      response = await this.getCreateClient().send(command);
    },
    readStatus: () => replicaSourceStatus.call(this, source),
    sleep: (ms) => this.sleep(ms),
    logger: this.logger,
    label: 'RDS DBInstance',
    logicalId,
    onInterrupt: 'ends-on-interrupt',
    remainingMs: enclosingDeadlineRemainingMs(),
    action: 'create of the read replica',
    nounText: source.key === 'SourceDBClusterIdentifier' ? 'source DB cluster' : 'source instance',
  });
  return response;
}
