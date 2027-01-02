import { sentSubnetGroupName } from '../../stored-name.js';
import {
  CreateDBClusterCommand,
  DeleteDBClusterCommand,
  DeleteDBInstanceCommand,
  ModifyDBClusterCommand,
  type CreateDBClusterCommandInput,
} from '@aws-sdk/client-rds';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { deferReadiness } from '../../deferred-readiness.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import type { ResourceCreateResult } from '../../../types/resource.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import type { RDSProvider } from '../rds-provider.js';
import { dbClusterAttributes } from './cluster-attributes.js';
import {
  type ServerlessV2ScalingProps,
  serverlessV2ScalingToSend,
  clusterCreateBackfillMembers,
  clusterCreateMultiAzMembers,
  clusterCreateScalarMembers,
  localWriteForwardingFlag,
  localWriteForwardingApplied,
  globalWriteForwardingFlag,
  globalWriteForwardingApplied,
} from './cluster-members.js';
import { clusterNetworkingCreateMembers } from './cluster-networking.js';
import { clusterCreatePreflight } from './cluster-create-preflight.js';
import {
  expressWriterIdentifier,
  isOwnExpressWriter,
  readExpressWriterId,
} from './express-writer.js';
import {
  isLimitlessSource,
  readRestoreBackup,
  readRestoreSource,
  readRestoreSnapshot,
  refuseRestoreEncryption,
  restoreCallName,
  restoreFollowUp,
  restoredDifferences,
  restoreWaitMs,
  sendClusterRestore,
  sendRestoreFollowUp,
  snapshotRestoreStaysUnencrypted,
  unusedRestoreKeys,
} from './cluster-restore.js';
import { continueAfterDeadline } from '../../../deployment/resource-deadline.js';

export async function createDBCluster(
  this: RDSProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  mask: ((text: string) => string) | undefined,
  replaying = false
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating DBCluster ${logicalId}`);
  const {
    tags,
    httpEndpoint,
    availabilityZones,
    globalClusterId,
    expressFlag,
    expressSkipped,
    restore,
    express,
    replicationSource,
    roles,
    effectiveProperties,
    logExports,
    dbClusterIdentifier,
  } = clusterCreatePreflight.call(this, logicalId, resourceType, properties, {
    replayingState: replaying,
  });
  const unused = unusedRestoreKeys(properties, restore);
  if (unused.length > 0) {
    this.logger.warn(
      safeMsg`DBCluster ${logicalId}: this ${restore === undefined ? 'create' : `${restore.kind} restore`} does not apply ${unused.join(', ')}, as in CloudFormation.`
    );
  }

  let limitless = false;
  // CloudFormation reads a declared snapshot even when point-in-time wins, so a missing one fails
  // the create.
  const declaredSnapshot = properties['SnapshotIdentifier'];
  if (
    restore?.kind === 'point-in-time' &&
    typeof declaredSnapshot === 'string' &&
    declaredSnapshot !== ''
  ) {
    await readRestoreSnapshot.call(this, declaredSnapshot, resourceType, logicalId, mask, false);
  }
  if (restore?.kind === 'point-in-time' && restore.source.by === 'identifier') {
    const source = await readRestoreSource.call(
      this,
      restore.source.value,
      resourceType,
      logicalId,
      mask
    );
    refuseRestoreEncryption(properties, source, resourceType, logicalId);
    limitless = isLimitlessSource(source);
  } else if (restore?.kind === 'point-in-time') {
    const backup = await readRestoreBackup.call(
      this,
      restore.source.value,
      resourceType,
      logicalId,
      mask
    );
    refuseRestoreEncryption(properties, backup, resourceType, logicalId);
    limitless = backup.limitless;
  } else if (restore?.kind === 'snapshot') {
    const snapshot = await readRestoreSnapshot.call(
      this,
      restore.snapshotIdentifier,
      resourceType,
      logicalId,
      mask
    );
    limitless = snapshot.limitless;
    if (snapshotRestoreStaysUnencrypted(properties, snapshot)) {
      this.logger.warn(
        safeMsg`DBCluster ${logicalId}: StorageEncrypted is true but the restore snapshot is not encrypted and no KmsKeyId is set, so the restored cluster is not encrypted, as in CloudFormation. Set KmsKeyId (alias/aws/rds is the default key) to encrypt it.`
      );
    }
  }

  let clusterLeftBehind = false;
  let createdResourceId: string | undefined;
  try {
    const serverlessV2Config = properties['ServerlessV2ScalingConfiguration'] as
      | ServerlessV2ScalingProps
      | undefined;

    const masterUserSecret = properties['MasterUserSecret'] as { KmsKeyId?: string } | undefined;

    const response = await (restore !== undefined
      ? sendClusterRestore.call(this, properties, restore, {
          dbClusterIdentifier,
          tags,
          logExports,
          availabilityZones,
          limitless,
        })
      : this.getCreateClient().send(
          new CreateDBClusterCommand({
            DBClusterIdentifier: dbClusterIdentifier,
            Engine: properties['Engine'] as string,
            EngineVersion: properties['EngineVersion'] as string | undefined,
            MasterUsername: properties['MasterUsername'] as string | undefined,
            MasterUserPassword: properties['MasterUserPassword'] as string | undefined,
            DatabaseName: properties['DatabaseName'] as string | undefined,
            Port: properties['Port'] != null ? Number(properties['Port']) : undefined,
            VpcSecurityGroupIds: properties['VpcSecurityGroupIds'] as string[] | undefined,
            DBSubnetGroupName: sentSubnetGroupName(
              'AWS::RDS::DBSubnetGroup',
              properties['DBSubnetGroupName']
            ),
            StorageEncrypted: properties['StorageEncrypted'] as boolean | undefined,
            KmsKeyId: properties['KmsKeyId'] as string | undefined,
            BackupRetentionPeriod:
              properties['BackupRetentionPeriod'] != null
                ? Number(properties['BackupRetentionPeriod'])
                : undefined,
            DeletionProtection: properties['DeletionProtection'] as boolean | undefined,
            ...(properties['ManageMasterUserPassword'] !== undefined && {
              ManageMasterUserPassword: properties['ManageMasterUserPassword'] as boolean,
            }),
            ...(masterUserSecret?.KmsKeyId !== undefined && {
              MasterUserSecretKmsKeyId: masterUserSecret.KmsKeyId,
            }),
            ...(properties['MonitoringRoleArn'] !== undefined && {
              MonitoringRoleArn: properties['MonitoringRoleArn'] as string,
            }),
            ...(properties['MonitoringInterval'] !== undefined && {
              MonitoringInterval: Number(properties['MonitoringInterval']),
            }),
            ...(properties['EnableIAMDatabaseAuthentication'] !== undefined && {
              EnableIAMDatabaseAuthentication: properties[
                'EnableIAMDatabaseAuthentication'
              ] as boolean,
            }),
            ...(properties['PubliclyAccessible'] !== undefined && {
              PubliclyAccessible: properties['PubliclyAccessible'] as boolean,
            }),
            ...(serverlessV2Config && {
              ServerlessV2ScalingConfiguration: serverlessV2ScalingToSend(serverlessV2Config),
            }),
            ...clusterCreateBackfillMembers(properties),
            ...clusterCreateMultiAzMembers(properties),
            ...(logExports !== undefined &&
              logExports.length > 0 && { EnableCloudwatchLogsExports: logExports }),
            ...clusterCreateScalarMembers(properties),
            ...(httpEndpoint !== undefined && { EnableHttpEndpoint: httpEndpoint }),
            ...clusterNetworkingCreateMembers(properties),
            ...(properties['ClusterScalabilityType'] != null && {
              ClusterScalabilityType: properties[
                'ClusterScalabilityType'
              ] as CreateDBClusterCommandInput['ClusterScalabilityType'],
            }),
            ...(properties['EngineMode'] != null && {
              EngineMode: properties['EngineMode'] as string,
            }),
            ...(availabilityZones !== undefined &&
              availabilityZones.length > 0 && { AvailabilityZones: availabilityZones }),
            ...(globalClusterId !== undefined && { GlobalClusterIdentifier: globalClusterId }),
            ...(replicationSource !== undefined && {
              ReplicationSourceIdentifier: replicationSource,
            }),
            ...(expressFlag !== undefined &&
              !expressSkipped && { WithExpressConfiguration: express }),
            ...(tags.length > 0 && { Tags: tags }),
          })
        ));
    clusterLeftBehind = true;
    createdResourceId = response.DBCluster?.DbClusterResourceId;
    reportCreatedResource(logicalId, resourceType, dbClusterIdentifier, createdResourceId);

    const cluster = response.DBCluster;
    if (!cluster) {
      throw new Error(`${restoreCallName(restore)} did not return DBCluster`);
    }
    if (restore !== undefined) {
      const differs = restoredDifferences(properties, cluster, restore);
      if (differs.length > 0) {
        this.logger.warn(
          safeMsg`DBCluster ${logicalId}: the restored cluster keeps its source's ${differs.join(', ')}, not the template's, as in CloudFormation: a restore does not set ${differs.length === 1 ? 'it' : 'them'}.`
        );
      }
    }

    this.logger.debug(`Successfully created DBCluster ${logicalId}: ${dbClusterIdentifier}`);

    const wantsDeletionProtection = properties['DeletionProtection'] === true;
    try {
      // The follow-up modify always carries BackupRetentionPeriod, so wait for `available` even
      // under --no-wait.
      if (restore !== undefined) {
        await this.waitForClusterAvailable(
          logicalId,
          dbClusterIdentifier,
          restoreWaitMs(),
          'being restored'
        );
        await sendRestoreFollowUp.call(
          this,
          logicalId,
          dbClusterIdentifier,
          restoreFollowUp(properties, logExports, limitless)
        );
        if (httpEndpoint === true && properties['EngineMode'] !== 'serverless') {
          const arn =
            cluster.DBClusterArn ??
            (await this.describeDBCluster(dbClusterIdentifier))?.DBClusterArn;
          if (arn === undefined)
            throw new Error('The restored DBCluster has no ARN to enable the Data API on');
          await this.sendHttpEndpointChange(logicalId, dbClusterIdentifier, arn, true);
          if (process.env['CDKD_NO_WAIT'] !== 'true') {
            await this.waitForClusterState(
              logicalId,
              dbClusterIdentifier,
              (live) => live.HttpEndpointEnabled === true,
              'HTTP endpoint (Data API) setting'
            );
          }
        }
      }
      if (process.env['CDKD_NO_WAIT'] !== 'true') {
        await this.waitForClusterAvailable(
          logicalId,
          dbClusterIdentifier,
          restore === undefined && replicationSource === undefined ? undefined : restoreWaitMs(),
          restore !== undefined
            ? 'applying the restored cluster settings'
            : replicationSource !== undefined
              ? 'replicating from its source'
              : undefined
        );
        if (localWriteForwardingFlag(properties['EnableLocalWriteForwarding']) === true) {
          await this.waitForClusterState(
            logicalId,
            dbClusterIdentifier,
            (cluster) => localWriteForwardingApplied(cluster, true),
            'local write forwarding setting'
          );
        }
        if (globalWriteForwardingFlag(properties['EnableGlobalWriteForwarding']) === true) {
          await this.waitForClusterState(
            logicalId,
            dbClusterIdentifier,
            globalWriteForwardingApplied,
            'global write forwarding setting'
          );
        }
        if (express) {
          await this.waitForInstanceAvailable(
            logicalId,
            expressWriterIdentifier(dbClusterIdentifier)
          );
        }
      } else {
        deferReadiness(logicalId, resourceType, dbClusterIdentifier, async (signal) => {
          await this.waitForClusterAvailable(
            logicalId,
            dbClusterIdentifier,
            undefined,
            undefined,
            signal
          );
          if (express) {
            await this.waitForInstanceAvailable(
              logicalId,
              expressWriterIdentifier(dbClusterIdentifier),
              undefined,
              undefined,
              signal
            );
          }
        });
      }

      // A role failure must not be treated as this cluster name's collision.
      if (roles !== 'skipped') {
        try {
          await this.applyAssociatedRoles(
            'cluster',
            logicalId,
            dbClusterIdentifier,
            roles,
            [],
            mask,
            undefined
          );
        } catch (roleError) {
          markAuxiliaryFailure(roleError, logicalId);
          throw roleError;
        }
      }

      const described = await this.describeDBCluster(dbClusterIdentifier);
      const expressWriterId = express
        ? await readExpressWriterId.call(this, dbClusterIdentifier, maskerOrIdentity(mask))
        : undefined;

      return {
        physicalId: dbClusterIdentifier,
        attributes: dbClusterAttributes(described, { expressWriterId }),
        ...(effectiveProperties !== undefined && { effectiveProperties }),
      };
    } catch (innerError) {
      let ownWriter = false;
      try {
        await continueAfterDeadline(async () => {
          if (wantsDeletionProtection) {
            try {
              await this.getClient().send(
                new ModifyDBClusterCommand({
                  DBClusterIdentifier: dbClusterIdentifier,
                  DeletionProtection: false,
                  ApplyImmediately: true,
                })
              );
            } catch (disableError) {
              this.logger.debug(
                maskerOrIdentity(mask)(
                  `Could not disable DeletionProtection on partially-created DBCluster ${dbClusterIdentifier}: ${describeAwsFailure(disableError).detail} (proceeding with DeleteDBCluster anyway)`
                )
              );
            }
          }
          // RDS refuses the cluster delete while its express writer exists; delete only a writer
          // that is a member of this cluster.
          ownWriter = express && (await isOwnExpressWriter.call(this, dbClusterIdentifier));
          if (ownWriter) {
            try {
              await this.getClient().send(
                new DeleteDBInstanceCommand({
                  DBInstanceIdentifier: expressWriterIdentifier(dbClusterIdentifier),
                  SkipFinalSnapshot: true,
                })
              );
            } catch (writerError) {
              if (!this.isNotFoundError(writerError, 'DBInstanceNotFoundFault')) throw writerError;
            }
          }
          await this.getClient().send(
            new DeleteDBClusterCommand({
              DBClusterIdentifier: dbClusterIdentifier,
              SkipFinalSnapshot: true,
            })
          );
          clusterLeftBehind = false;
          retractCreatedResource(logicalId, resourceType, dbClusterIdentifier);
          this.logger.debug(
            `Delete requested for partially-created DBCluster ${logicalId} (${dbClusterIdentifier}) after wiring failure (not waiting for deleted state)`
          );
        });
      } catch (cleanupError) {
        // Keep the created-before-failure mark even when not found: it can be read-after-create
        // lag.
        const retiring = await this.partialClusterRetiring(dbClusterIdentifier);
        if (retiring !== undefined) {
          this.logger.debug(
            maskerOrIdentity(mask)(
              `Cleanup delete of partially-created DBCluster ${logicalId} refused: ${maskerOrIdentity(mask)(describeAwsFailure(cleanupError).detail)}`
            )
          );
          this.logger.warn(
            maskerOrIdentity(mask)(
              `Partially-created DBCluster ${logicalId} (${dbClusterIdentifier}) is ${retiring === 'gone' ? 'read as already deleted' : "already in status 'deleting'"}; cdkd did not delete it again. Outside a rollback's re-create, the failed deploy's rollback journal still records it, so ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')} confirms it is gone`
            )
          );
          throw innerError;
        }
        const aws = pasteableAwsCommand();
        const unprotect = wantsDeletionProtection
          ? aws`aws rds modify-db-cluster --db-cluster-identifier ${dbClusterIdentifier} --no-deletion-protection --apply-immediately; `
          : aws``;
        const writer = ownWriter
          ? aws`aws rds delete-db-instance --db-instance-identifier ${expressWriterIdentifier(dbClusterIdentifier)} --skip-final-snapshot; `
          : aws``;
        // Secrecy: AWS text (caller ARN, echoed inputs) goes to debug only, masked.
        const m = maskerOrIdentity(mask);
        const cleanupFailure = describeAwsFailure(cleanupError);
        const cleanupHead = `Failed to delete partially-created DBCluster ${logicalId} (${dbClusterIdentifier}): `;
        if (cleanupFailure.redacted) {
          this.logger.debug(m(`${cleanupHead}${m(cleanupFailure.detail)}`));
        }
        this.logger.warn(
          `${cleanupHead}${cleanupFailure.redacted ? `${m(cleanupFailure.summary)} ` : `${m(cleanupFailure.detail)}. `}THE CLUSTER IS STILL RUNNING AND BILLING. Outside a rollback's re-create, the failed deploy's rollback journal records it for ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')}${wantsDeletionProtection ? ', which cannot delete it while its DeletionProtection is on' : ''}; otherwise delete it yourself: ${aws`${unprotect}${writer}aws rds delete-db-cluster --db-cluster-identifier ${dbClusterIdentifier} --skip-final-snapshot`.render()}`
        );
      }
      throw innerError;
    }
  } catch (error) {
    const thrown =
      error instanceof ProvisioningError
        ? error
        : this.wrapCaughtError(
            mask,
            error,
            (text) =>
              new ProvisioningError(
                `Failed to create DBCluster ${logicalId}: ${text}`,
                resourceType,
                logicalId,
                dbClusterIdentifier,
                error instanceof Error ? error : undefined
              )
          );
    // Mark only after CreateDBCluster returned: before that the name may be another owner's
    // cluster.
    if (clusterLeftBehind) {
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
