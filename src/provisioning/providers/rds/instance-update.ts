import {
  DescribeDBEngineVersionsCommand,
  ModifyDBInstanceCommand,
  PromoteReadReplicaCommand,
  type DBInstance,
  type ModifyDBInstanceCommandInput,
} from '@aws-sdk/client-rds';
import { enclosingDeadlineRemainingMs } from '../../../deployment/resource-deadline.js';
import { deployReplaceCommand } from '../../../utils/pasteable-command.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { createMaskedLogSinks, withDerivedNameMasks } from '../../masked-retry-logger.js';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { dbInstanceAttributes } from './instance-attributes.js';
import { protectedReplacementAdvice } from '../../replacement-protection-advice.js';
import { modifyDbInstanceWhenAvailable } from '../db-instance-modify-retry.js';
import { associatedRoleList } from '../db-associated-roles.js';
import { dbInstanceEngineChangeIsInPlace } from '../../../analyzer/replacement-rules.js';
import type { RDSProvider } from '../rds-provider.js';
import {
  masterUserPasswordToSend,
  masterCredentialSettingsChanged,
  managedPasswordSettingRides,
  passwordAuthenticationCompanion,
  passwordAuthenticationMissingText,
  masterUserAuthenticationTypeToSend,
  managedPasswordOnRemoval,
} from './master-credentials.js';
import {
  instanceModifyBackfillMembers,
  instanceParameterGroupPendingReboot,
  instanceParameterGroupApplying,
  desiredLogExports,
  instanceProcessorFeatureMembers,
  processorFeaturesSettled,
  logExportsDelta,
  logExportsApplied,
  instanceAvailabilityZoneKept,
  withPreviousAvailabilityZone,
  backupReplicationPlan,
} from './instance-members.js';
import { applyBackupReplication } from './calls.js';
import {
  guardKeylessReplicationRestart,
  withKeptBackupReplication,
} from './backup-replication-guard.js';
import {
  additionalStorageVolumeChanges,
  additionalStorageVolumesSettled,
  sendableVolumeLists,
} from './additional-storage-volumes.js';
import {
  isLiveReadReplica,
  refuseMalformedReplicaSource,
  replicaSourceChange,
  ownScopeOf,
  sameReplicaSource,
  liveReplicaSource,
  withPreviousReplicaSource,
} from './read-replica.js';
import {
  refuseManagedPasswordOffRevert,
  refuseUnrestorableReplicaSource,
} from './instance-revert-refusals.js';
import {
  SNAPSHOT_RESTORE_KEYS,
  changedCreateTimeKeys,
  unconfirmedCreateTimeKeys,
} from './instance-restore.js';
import { POINT_IN_TIME_KEYS, declaresPointInTimeRestore } from './instance-pitr.js';
import { waitForRevertReadback } from './instance-revert-wait.js';
import {
  blockingMovedChanges,
  movedAttributeChanges,
  movedChangesText,
  unappliedMovedChanges,
  waitsForMovedChanges,
  withCertificateRotationInPlace,
  withoutUnappliedMovedAttributes,
} from './instance-moved-attributes.js';
import {
  refuseClusterManagedRevert,
  withoutUnchangedClusterKeys,
} from './cluster-managed-member-keys.js';
import { deferReadiness } from '../../deferred-readiness.js';
import { keptFields } from '../../kept-list-members.js';

export async function updateDBInstance(
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating DBInstance ${logicalId}: ${physicalId}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  await refuseClusterManagedRevert.call(
    this,
    properties,
    previousProperties,
    resourceType,
    logicalId,
    physicalId,
    context
  );
  const roles = this.desiredAssociatedRoles(properties, resourceType, logicalId, physicalId, false);
  const logExportConfig = logExportsDelta(
    desiredLogExports(properties, resourceType, logicalId, physicalId),
    previousProperties['EnableCloudwatchLogsExports']
  );
  const processorMembers = instanceProcessorFeatureMembers(
    properties,
    previousProperties,
    resourceType,
    logicalId,
    physicalId
  );
  sendableVolumeLists(
    properties,
    previousProperties,
    resourceType,
    logicalId,
    physicalId,
    context?.replayingState === true ? () => {} : undefined
  );
  const replication = await guardKeylessReplicationRestart.call(
    this,
    backupReplicationPlan(
      properties,
      previousProperties,
      resourceType,
      logicalId,
      physicalId,
      context?.replayingState === true || context?.desiredFromAwsReadback === true,
      (message) => this.logger.warn(message)
    ),
    resourceType,
    logicalId,
    physicalId,
    context
  );
  // Keep outside the try: its ProvisioningError must not be re-wrapped.
  const sendable = withoutUnchangedClusterKeys(properties, previousProperties, context);
  const vpcSgIds = await this.securityGroupsToSend(
    'DBInstance',
    logicalId,
    physicalId,
    resourceType,
    sendable,
    previousProperties,
    context
  );
  const lifecycleSupport = this.engineLifecycleSupportToSend(
    'DB instance',
    logicalId,
    physicalId,
    resourceType,
    properties,
    previousProperties,
    context
  );
  let authenticationType = masterUserAuthenticationTypeToSend(
    properties,
    previousProperties,
    context
  );
  let passwordCompanion = passwordAuthenticationCompanion(
    properties,
    previousProperties,
    authenticationType
  );
  if (passwordCompanion?.kind === 'missing' && context?.replayingState === true) {
    this.logger.warn(
      safeMsg`${logicalId}: the rollback leaves MasterUserAuthenticationType as it is, because the restored properties declare neither MasterUserPassword nor ManageMasterUserPassword: true, which RDS needs beside a switch to password`
    );
    authenticationType = undefined;
    passwordCompanion = undefined;
  }
  if (passwordCompanion?.kind === 'missing') {
    throw markNonRetryable(
      new ProvisioningError(
        passwordAuthenticationMissingText(resourceType, logicalId),
        resourceType,
        logicalId,
        physicalId
      )
    );
  }

  refuseMalformedReplicaSource(properties, resourceType, logicalId, physicalId);
  const sourceChange =
    declaresPointInTimeRestore(previousProperties) || declaresPointInTimeRestore(properties)
      ? ({ kind: 'unchanged', keys: [], removed: [] } as const)
      : replicaSourceChange(properties, previousProperties);
  if (context?.desiredFromAwsReadback === true) {
    const names = { resourceType, logicalId, physicalId };
    refuseManagedPasswordOffRevert(properties, previousProperties, names);
  }
  if (context?.desiredFromAwsReadback === true && sourceChange.kind === 'immutable') {
    const own = { region: await this.getClient().config.region() };
    refuseUnrestorableReplicaSource(sourceChange, properties, previousProperties, own, {
      resourceType,
      logicalId,
      physicalId,
    });
  }
  const restoreKeys = [
    ...SNAPSHOT_RESTORE_KEYS,
    ...POINT_IN_TIME_KEYS,
    ...(declaresPointInTimeRestore(previousProperties)
      ? ['SourceDBInstanceIdentifier', 'SourceDBClusterIdentifier']
      : []),
  ];
  const changedRestoreKeys = changedCreateTimeKeys(
    restoreKeys,
    properties,
    previousProperties,
    context?.changedProperties,
    context?.noEchoOnlyChangedProperties
  );
  const unconfirmedRestoreKeys = unconfirmedCreateTimeKeys(
    restoreKeys,
    properties,
    previousProperties,
    context?.noEchoOnlyChangedProperties
  );
  for (const key of unconfirmedRestoreKeys) context?.keptNoEchoOnlyProperty?.(key);
  if (unconfirmedRestoreKeys.length > 0) {
    this.logger.warn(
      safeMsg`DBInstance ${logicalId}: ${unconfirmedRestoreKeys.join(', ')} may have changed (a NoEcho value cdkd cannot compare with its record); not applied: an instance is restored only when it is created.`
    );
  }
  if (
    changedRestoreKeys.length > 0 &&
    context?.replayingState !== true &&
    context?.desiredFromAwsReadback !== true
  ) {
    const { mask: restoreMask } = withDerivedNameMasks(
      this.logger,
      createMaskedLogSinks(this.logger, context?.maskSecrets),
      [[previousProperties['DBInstanceIdentifier'], physicalId]]
    );
    const fromSnapshot = changedRestoreKeys.some((key) =>
      (SNAPSHOT_RESTORE_KEYS as readonly string[]).includes(key)
    );
    const toPointInTime = changedRestoreKeys.some(
      (key) => !(SNAPSHOT_RESTORE_KEYS as readonly string[]).includes(key)
    );
    const how =
      fromSnapshot && toPointInTime
        ? 'from a snapshot or to a point in time'
        : fromSnapshot
          ? 'from a snapshot'
          : 'to a point in time';
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      restoreMask(
        `${changedRestoreKeys.join(' and ')} cannot be added or changed on an existing DB instance — ` +
          `an instance is restored ${how} only when it is created. CloudFormation answers ` +
          `the same change with a new instance; cdkd replaces it only with the replace ` +
          `flags below. Removing it changes nothing. ` +
          `Nothing was applied to DB instance ${physicalId}. To keep the instance as it is, ` +
          (toPointInTime
            ? `declare the values the previous deploy declared (or none, if it declared none). `
            : `declare the snapshot the previous deploy declared (or none, if it declared none). `) +
          `To replace it with an instance restored ${fromSnapshot && !toPointInTime ? 'from the snapshot' : 'as declared'}, ` +
          (String(previousProperties['DeletionProtection']) === 'true'
            ? protectedReplacementAdvice({
                evidence: "cdkd's properties for this DB instance carry DeletionProtection: true",
                replaceFlags: deployReplaceCommand(true),
                disable: {
                  before: 'aws rds modify-db-instance --db-instance-identifier',
                  identifier: physicalId,
                  after: '--no-deletion-protection --apply-immediately',
                  maskSecrets: restoreMask,
                },
              })
            : 'note AWS::RDS::DBInstance is a stateful type: re-run with ' +
              `${deployReplaceCommand(true)} (this deletes the instance ` +
              'and its data). The replace flags apply to the WHOLE deploy, so run them with ' +
              'nothing else pending')
      )
    );
  }

  try {
    const volumeChanges = await additionalStorageVolumeChanges(
      properties,
      previousProperties,
      () => this.describeDBInstance(physicalId),
      {
        rollback: context?.replayingState === true,
        fromReadback: context?.desiredFromAwsReadback === true,
      },
      resourceType,
      logicalId,
      physicalId,
      (message) => this.logger.warn(message)
    );
    const { mask: sourceMask } = withDerivedNameMasks(
      this.logger,
      createMaskedLogSinks(this.logger, context?.maskSecrets),
      [[previousProperties['DBInstanceIdentifier'], physicalId]]
    );
    let sourceKept = sourceChange.kind !== 'immutable';
    let liveSourceRead = 'read' as 'read' | 'not-found' | 'unreadable';
    if (!sourceKept) {
      const live = await this.describeDBInstance(physicalId).then(
        (instance) => {
          if (instance === undefined) liveSourceRead = 'not-found';
          return instance;
        },
        (err: unknown) => {
          liveSourceRead =
            (err as { name?: unknown } | null)?.name === 'DBInstanceNotFoundFault'
              ? 'not-found'
              : 'unreadable';
          this.logger.debug(
            sourceMask(
              safeMsg`DBInstance ${logicalId}: could not read the live replica source: ${describeAwsFailure(err).summary}`
            )
          );
          return undefined;
        }
      );
      sourceKept = sourceChange.keys.every((key) => {
        const liveSource = liveReplicaSource(live, key);
        const desiredSource = properties[key];
        return (
          liveSource !== undefined &&
          typeof desiredSource === 'string' &&
          desiredSource !== '' &&
          sameReplicaSource(liveSource, desiredSource, ownScopeOf(live?.DBInstanceArn))
        );
      });
    }
    const sourceKeys = sourceChange.keys.join(' and ');
    const stateBorne = context?.replayingState === true || context?.desiredFromAwsReadback === true;
    if (!sourceKept && !stateBorne) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        sourceMask(
          `${sourceKeys} cannot be added or changed on an existing DB instance — ` +
            `an instance becomes a read replica only when it is created. CloudFormation ` +
            `answers the same change with a new instance; cdkd replaces it only with the ` +
            `replace flags below. Removing it promotes the ` +
            `replica instead` +
            (sourceChange.removed.length > 0
              ? ` (here it replaces ${sourceChange.removed.join(' and ')}, so nothing is promoted)`
              : '') +
            `. Nothing was applied to DB instance ${physicalId}. ` +
            (liveSourceRead === 'not-found'
              ? `RDS reports no such DB instance: it was deleted outside cdkd, so the state ` +
                `record no longer matches AWS. `
              : liveSourceRead === 'unreadable'
                ? `cdkd could not read the instance's live replica source (an AWS read ` +
                  `failed), so it could not tell whether the instance already replicates the ` +
                  `declared source; a re-run may succeed. `
                : '') +
            `To keep the instance as it is, declare the source the previous deploy declared ` +
            `(or none, if it declared none). To replace it with a new read replica, ` +
            (String(previousProperties['DeletionProtection']) === 'true'
              ? protectedReplacementAdvice({
                  evidence: "cdkd's properties for this DB instance carry DeletionProtection: true",
                  replaceFlags: deployReplaceCommand(true),
                  disable: {
                    before: 'aws rds modify-db-instance --db-instance-identifier',
                    identifier: physicalId,
                    after: '--no-deletion-protection --apply-immediately',
                    maskSecrets: sourceMask,
                  },
                })
              : 'note AWS::RDS::DBInstance is a stateful type: re-run with ' +
                `${deployReplaceCommand(true)} (this deletes the instance ` +
                'and its data). The replace flags apply to the WHOLE deploy, so run them with ' +
                'nothing else pending')
        )
      );
    }
    if (!sourceKept) {
      this.logger.warn(
        sourceMask(
          safeMsg`DBInstance ${logicalId} (${physicalId}): ${sourceKeys} cannot be ` +
            safeMsg`added or changed in place (an instance becomes a read replica only when it is ` +
            safeMsg`created), so the instance keeps its current replication and cdkd records that.`
        )
      );
    }

    // The physical id can be a pre-rotation secret value the masker never resolved, so pair it
    // with the recorded name.
    // cfn-verdict: rds-instance-az-change (dated in scripts/cfn-verdicts.ts, #8006)
    const { mask: zoneMask } = withDerivedNameMasks(
      this.logger,
      createMaskedLogSinks(this.logger, context?.maskSecrets),
      [[previousProperties['DBInstanceIdentifier'], physicalId]]
    );
    const desiredZone = properties['AvailabilityZone'];
    // A rollback to a record with no zone keeps none: recording the current zone makes the next
    // deploy see a refused removal.
    let zoneKept =
      context?.desiredFromAwsReadback === true ||
      (context?.replayingState === true && (desiredZone == null || desiredZone === '')) ||
      instanceAvailabilityZoneKept(properties, previousProperties);
    // The cast stops narrowing to 'read': the value is assigned inside callbacks.
    let liveZoneRead = 'read' as 'read' | 'not-found' | 'unreadable';
    if (!zoneKept && typeof desiredZone === 'string' && desiredZone !== '') {
      const liveZone = await this.describeDBInstance(physicalId).then(
        (instance) => {
          if (instance === undefined) liveZoneRead = 'not-found';
          return instance?.AvailabilityZone;
        },
        (err: unknown) => {
          liveZoneRead =
            (err as { name?: unknown } | null)?.name === 'DBInstanceNotFoundFault'
              ? 'not-found'
              : 'unreadable';
          this.logger.debug(
            zoneMask(
              safeMsg`DBInstance ${logicalId}: could not read the live zone: ${describeAwsFailure(err).summary}`
            )
          );
          return undefined;
        }
      );
      // A failed update cannot have moved the instance, so its revert keeps the zone on no answer.
      zoneKept =
        liveZone === desiredZone ||
        (liveZoneRead === 'unreadable' && context?.previousIsAttempted !== undefined);
    }
    if (!zoneKept && context?.replayingState !== true) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        zoneMask(
          `AvailabilityZone cannot change on an existing DB instance — ModifyDBInstance has no ` +
            `such member. CloudFormation answers the same change with a new instance; cdkd ` +
            `replaces it only with the replace flags below. ` +
            `Nothing was applied to DB instance ${physicalId}. ` +
            (liveZoneRead === 'not-found'
              ? `RDS reports no such DB instance: it was deleted outside cdkd, so the state ` +
                `record no longer matches AWS. `
              : liveZoneRead === 'unreadable'
                ? `cdkd could not read the instance's live zone (an AWS read failed), so it ` +
                  `could not tell whether the instance already sits in the declared one; a ` +
                  `re-run may succeed. `
                : '') +
            `To keep the instance where it ` +
            `is, declare the zone the previous deploy declared (or none, if it declared none), ` +
            `or drop the zone and declare MultiAZ: true. The replace flags below apply to the ` +
            `WHOLE deploy: every other stateful resource in the same run whose in-place update ` +
            `is refused or that needs a replacement is recreated too, so run them with nothing ` +
            `else pending. To move it, ` +
            (String(previousProperties['DeletionProtection']) === 'true'
              ? protectedReplacementAdvice({
                  evidence: "cdkd's properties for this DB instance carry DeletionProtection: true",
                  replaceFlags: deployReplaceCommand(true),
                  disable: {
                    before: 'aws rds modify-db-instance --db-instance-identifier',
                    identifier: physicalId,
                    after: '--no-deletion-protection --apply-immediately',
                    maskSecrets: zoneMask,
                  },
                })
              : 'note AWS::RDS::DBInstance is a stateful type: re-run with ' +
                `${deployReplaceCommand(true)} to recreate it in the new zone ` +
                '(this deletes the instance and its data)')
        )
      );
    }
    if (!zoneKept) {
      this.logger.warn(
        zoneMask(
          safeMsg`DBInstance ${logicalId} (${physicalId}): AvailabilityZone cannot change in place ` +
            safeMsg`(ModifyDBInstance has no such member), so the instance keeps its current zone ` +
            safeMsg`and cdkd records that zone.`
        )
      );
    }
    // Promotion cannot be undone: keep it after every refusal. Never promote on rollback replay;
    // RDS refuses to promote a standalone.
    let promotionSkipped = false;
    if (sourceChange.kind === 'promote') {
      const live = await this.describeDBInstance(physicalId);
      if (isLiveReadReplica(live) && context?.replayingState === true) {
        promotionSkipped = true;
        this.logger.warn(
          sourceMask(
            safeMsg`DBInstance ${logicalId} (${physicalId}): the rollback does not promote the read replica (a promotion cannot be undone, and the instance was a replica before this deploy), so cdkd records its source.`
          )
        );
      } else if (isLiveReadReplica(live)) {
        this.logger.info(
          safeMsg`Promoting DBInstance ${logicalId} to a standalone instance (${sourceKeys} was removed), as CloudFormation does`
        );
        let replica = live;
        await modifyDbInstanceWhenAvailable({
          send: async () => {
            // RDS took a promotion whose answer was lost.
            if (replica !== undefined && !isLiveReadReplica(replica)) return;
            await this.getClient().send(
              new PromoteReadReplicaCommand({
                DBInstanceIdentifier: physicalId,
                ...(properties['BackupRetentionPeriod'] != null && {
                  BackupRetentionPeriod: Number(properties['BackupRetentionPeriod']),
                }),
                ...(properties['PreferredBackupWindow'] != null && {
                  PreferredBackupWindow: properties['PreferredBackupWindow'] as string,
                }),
              })
            );
          },
          readStatus: async () => {
            replica = await this.describeDBInstance(physicalId);
            return replica?.DBInstanceStatus;
          },
          sleep: (ms) => this.sleep(ms),
          logger: this.logger,
          label: 'RDS DBInstance',
          action: 'promotion',
          logicalId,
          onInterrupt: 'ends-on-interrupt',
          remainingMs: enclosingDeadlineRemainingMs(),
        });
        // The following ModifyDBInstance needs the promotion finished, so wait even under
        // --no-wait.
        await this.waitForInstanceState(
          logicalId,
          physicalId,
          (instance) => instance.DBInstanceStatus === 'available' && !isLiveReadReplica(instance),
          'promotion to a standalone instance'
        );
      } else {
        this.logger.debug(
          safeMsg`DBInstance ${logicalId} is no longer a read replica; nothing to promote`
        );
      }
    }

    const zoneEffective = zoneKept
      ? undefined
      : withPreviousAvailabilityZone(properties, previousProperties);
    const effectiveProperties =
      sourceKept && !promotionSkipped
        ? zoneEffective
        : withPreviousReplicaSource(zoneEffective ?? properties, previousProperties);
    // Modify takes CFn Port as DBPortNumber. StorageEncrypted and MasterUsername are create-only
    // and not sent.
    const masterUserSecret = properties['MasterUserSecret'] as { KmsKeyId?: string } | undefined;
    const sendCredentialSettings = masterCredentialSettingsChanged(
      properties,
      previousProperties,
      context
    );
    const sendManagedPasswordSetting = managedPasswordSettingRides(
      sendCredentialSettings,
      authenticationType
    );
    const instancePassword =
      masterUserPasswordToSend(properties, previousProperties, context) ??
      (passwordCompanion?.kind === 'password' ? passwordCompanion.password : undefined);
    // ModifyDBInstance omission means unchanged. On removal, reset only what CloudFormation
    // resets; keep the rest.
    const manageMasterUserPasswordOff = managedPasswordOnRemoval(properties, previousProperties);
    let liveInstance: Promise<number | undefined> | undefined;
    const backfillMembers = await instanceModifyBackfillMembers(
      properties,
      previousProperties,
      () =>
        (liveInstance ??= this.describeDBInstance(physicalId).then(
          (instance) => instance?.AllocatedStorage
        )),
      logicalId,
      context
    );
    let modified: DBInstance | undefined;
    let modifyInput: ModifyDBInstanceCommandInput | undefined;
    await modifyDbInstanceWhenAvailable({
      send: async () => {
        modifyInput = {
          DBInstanceIdentifier: physicalId,
          DBInstanceClass: properties['DBInstanceClass'] as string | undefined,
          PubliclyAccessible: properties['PubliclyAccessible'] as boolean | undefined,
          ApplyImmediately: true,
          ...backfillMembers,
          DeletionProtection: sendable['DeletionProtection'] as boolean | undefined,
          ...(previousProperties['Engine'] !== properties['Engine'] &&
            dbInstanceEngineChangeIsInPlace(previousProperties['Engine'], properties['Engine']) && {
              Engine: properties['Engine'] as string,
            }),
          ...(sendable['Port'] !== undefined && {
            DBPortNumber: Number(sendable['Port']),
          }),
          ...(instancePassword !== undefined && { MasterUserPassword: instancePassword }),
          ...(vpcSgIds !== undefined && { VpcSecurityGroupIds: vpcSgIds }),
          // KmsKeyId (storage encryption) is immutable and not sent here.
          ...((sendCredentialSettings || passwordCompanion?.kind === 'managed') &&
            masterUserSecret?.KmsKeyId !== undefined && {
              MasterUserSecretKmsKeyId: masterUserSecret.KmsKeyId,
            }),
          ...(sendManagedPasswordSetting &&
            properties['ManageMasterUserPassword'] !== undefined && {
              ManageMasterUserPassword: properties['ManageMasterUserPassword'] as boolean,
            }),
          ...(manageMasterUserPasswordOff && { ManageMasterUserPassword: false }),
          ...(properties['MonitoringRoleArn'] !== undefined && {
            MonitoringRoleArn: properties['MonitoringRoleArn'] as string,
          }),
          ...(properties['MonitoringInterval'] != null && {
            MonitoringInterval: Number(properties['MonitoringInterval']),
          }),
          EnableIAMDatabaseAuthentication: sendable['EnableIAMDatabaseAuthentication'] as
            | boolean
            | undefined,
          ...(logExportConfig !== undefined && {
            CloudwatchLogsExportConfiguration: logExportConfig,
          }),
          ...processorMembers,
          ...(volumeChanges !== undefined && { AdditionalStorageVolumes: volumeChanges }),
          ...(lifecycleSupport.value !== undefined && {
            EngineLifecycleSupport: lifecycleSupport.value,
          }),
          ...(authenticationType !== undefined && {
            MasterUserAuthenticationType: authenticationType,
          }),
        };
        const response = await this.getClient().send(new ModifyDBInstanceCommand(modifyInput));
        modified = response.DBInstance;
        return response;
      },
      readStatus: async () => (await this.describeDBInstance(physicalId))?.DBInstanceStatus,
      sleep: (ms) => this.sleep(ms),
      logger: this.logger,
      label: 'RDS DBInstance',
      logicalId,
      onInterrupt: 'ends-on-interrupt',
      remainingMs: enclosingDeadlineRemainingMs(),
    });

    // Warn only after the call carrying the reset is accepted.
    lifecycleSupport.warn();
    this.logger.debug(`Successfully updated DBInstance ${logicalId}`);

    if (process.env['CDKD_NO_WAIT'] !== 'true' && logExportConfig !== undefined) {
      await this.waitForInstanceState(
        logicalId,
        physicalId,
        (instance) =>
          logExportsApplied(
            logExportConfig,
            instance.EnabledCloudwatchLogsExports,
            instance.PendingModifiedValues?.PendingCloudwatchLogsExports
          ),
        'CloudWatch Logs exports change'
      );
    }
    if (
      process.env['CDKD_NO_WAIT'] !== 'true' &&
      (processorMembers.ProcessorFeatures !== undefined ||
        processorMembers.UseDefaultProcessorFeatures !== undefined)
    ) {
      await this.waitForInstanceState(
        logicalId,
        physicalId,
        processorFeaturesSettled(processorMembers.ProcessorFeatures, modified),
        'processor features change'
      );
    }
    if (process.env['CDKD_NO_WAIT'] !== 'true' && volumeChanges !== undefined) {
      await this.waitForInstanceState(
        logicalId,
        physicalId,
        additionalStorageVolumesSettled(volumeChanges, modified),
        'additional storage volumes change'
      );
    }

    const moved = await withCertificateRotationInPlace(
      movedAttributeChanges(properties, previousProperties, backfillMembers, context),
      modified?.Engine ?? (properties['Engine'] as string | undefined),
      modified?.EngineVersion ??
        (properties['EngineVersion'] == null ? undefined : String(properties['EngineVersion'])),
      async (engine, engineVersion) =>
        (
          await this.getClient().send(
            new DescribeDBEngineVersionsCommand({ Engine: engine, EngineVersion: engineVersion })
          )
        ).DBEngineVersions?.[0]?.SupportsCertificateRotationWithoutRestart,
      (error) =>
        this.logger.debug(
          sourceMask(
            safeMsg`DBInstance ${logicalId}: could not read whether its engine version rotates a CA certificate without a restart, so the update does not wait for the certificate: ${describeAwsFailure(error).summary}`
          )
        )
    );
    const movedApplied = (instance: DBInstance): boolean =>
      moved === undefined ||
      blockingMovedChanges(moved, unappliedMovedChanges(moved, instance)).length === 0;
    const noWait = process.env['CDKD_NO_WAIT'] === 'true';
    if (!noWait && moved !== undefined && waitsForMovedChanges(moved)) {
      await this.waitForInstanceState(logicalId, physicalId, movedApplied, movedChangesText(moved));
    }

    // As CloudFormation does, reboot for a `pending-reboot` group even if this update did not
    // change the group.
    let described = await this.describeDBInstance(physicalId);
    const sentGroup = backfillMembers.DBParameterGroupName;
    if (
      sentGroup !== undefined ||
      instanceParameterGroupPendingReboot(described) ||
      instanceParameterGroupApplying(described)
    ) {
      described = await this.rebootForPendingParameterGroup(
        logicalId,
        physicalId,
        sentGroup,
        String(properties['CertificateRotationRestart']) === 'true',
        true
      );
    }

    await this.applyAssociatedRoles(
      'instance',
      logicalId,
      physicalId,
      roles,
      associatedRoleList(previousProperties['AssociatedRoles'], {
        featureNameRequired: true,
      }) ?? [],
      context?.maskSecrets,
      context
    );

    await applyBackupReplication.call(
      this,
      logicalId,
      physicalId,
      replication,
      context?.desiredFromAwsReadback === true
    );

    if (described?.DBInstanceArn) {
      await this.applyTagDiff(
        described.DBInstanceArn,
        resourceType,
        logicalId,
        previousProperties['Tags'],
        properties['Tags']
      );
    }

    const unapplied =
      moved !== undefined
        ? blockingMovedChanges(moved, unappliedMovedChanges(moved, described))
        : [];
    if (noWait && unapplied.length > 0 && moved !== undefined) {
      deferReadiness(logicalId, resourceType, physicalId, (signal) =>
        this.waitForInstanceState(
          logicalId,
          physicalId,
          movedApplied,
          movedChangesText(moved),
          signal
        )
      );
    }

    const applied =
      replication.kept === true
        ? withKeptBackupReplication(effectiveProperties ?? properties, previousProperties)
        : effectiveProperties;
    await waitForRevertReadback.call(
      this,
      logicalId,
      physicalId,
      modifyInput,
      applied ?? properties,
      previousProperties,
      // A new CA certificate may stay out of use until a reboot.
      moved === undefined || waitsForMovedChanges(moved) ? [] : ['CACertificateIdentifier'],
      context
    );

    return {
      physicalId,
      wasReplaced: false,
      ...keptFields(resourceType, properties, context?.desiredFromAwsReadback),
      attributes: withoutUnappliedMovedAttributes(
        dbInstanceAttributes(described, { settled: !noWait }),
        unapplied
      ),
      ...(applied !== undefined && { effectiveProperties: applied }),
    };
  } catch (error) {
    // Rethrow unwrapped so the deploy engine's `--replace` fallback sees the type.
    if (error instanceof ResourceUpdateNotSupportedError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update DBInstance ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}
