import {
  DescribeDBEngineVersionsCommand,
  ModifyDBInstanceCommand,
  PromoteReadReplicaCommand,
  type DBInstance,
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
import {
  blockingMovedChanges,
  movedAttributeChanges,
  movedChangesText,
  unappliedMovedChanges,
  waitsForMovedChanges,
  withCertificateRotationInPlace,
  withoutUnappliedMovedAttributes,
} from './instance-moved-attributes.js';
import { deferReadiness } from '../../deferred-readiness.js';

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
  // go-to-k/cdkd#3994: a malformed desired Tags is refused before any call.
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  // go-to-k/cdkd#5640: likewise a malformed AssociatedRoles, on every path.
  const roles = this.desiredAssociatedRoles(properties, resourceType, logicalId, physicalId, false);
  // go-to-k/cdkd#5640: refused before any call when malformed; a removal
  // disables what the previous template declared, as CloudFormation does.
  const logExportConfig = logExportsDelta(
    desiredLogExports(properties, resourceType, logicalId, physicalId),
    previousProperties['EnableCloudwatchLogsExports']
  );
  // go-to-k/cdkd#5640: sent only when either property changed, as
  // CloudFormation sends them; a malformed value it would send is refused
  // before any call.
  const processorMembers = instanceProcessorFeatureMembers(
    properties,
    previousProperties,
    resourceType,
    logicalId,
    physicalId
  );
  // go-to-k/cdkd#5640: a malformed desired volume list the update would send,
  // or a case-only rename, is refused before any call
  // (`./additional-storage-volumes.ts`).
  // A rollback replay warns instead (inside the update), sending no volume change.
  sendableVolumeLists(
    properties,
    previousProperties,
    resourceType,
    logicalId,
    physicalId,
    context?.replayingState === true ? () => {} : undefined
  );
  // go-to-k/cdkd#5640: decided as CloudFormation decides it, refused before
  // any call when the template misuses it (a state-borne bag only warns).
  // go-to-k/cdkd#7538: a keyless restart of an encrypted instance's
  // replication is refused here too (a rollback replay keeps it and warns).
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
  // Outside the try: it throws only its own ProvisioningError, which names
  // the cause and must not be re-wrapped.
  const vpcSgIds = await this.securityGroupsToSend(
    'DBInstance',
    logicalId,
    physicalId,
    resourceType,
    properties,
    previousProperties,
    context
  );
  // go-to-k/cdkd#5640 / #8006: a changed EngineLifecycleSupport is sent; a
  // removed one resets to AWS's default, warned once the call is accepted.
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
  // A rollback replay cannot fix the record: it reverts every other member
  // and leaves the type as it is, with a warning.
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

  // go-to-k/cdkd#5640: the read replica's source (`./read-replica.ts`).
  refuseMalformedReplicaSource(properties, resourceType, logicalId, physicalId);
  // A point-in-time restore's source is no replica's: the restore-key refusal
  // below owns a change, and a removal has nothing to promote. Either side
  // counts: a rollback replay restoring a point-in-time record over one whose
  // template dropped the keys hands the record over as `properties`.
  const sourceChange =
    declaresPointInTimeRestore(previousProperties) || declaresPointInTimeRestore(properties)
      ? ({ kind: 'unchanged', keys: [], removed: [] } as const)
      : replicaSourceChange(properties, previousProperties);
  // go-to-k/cdkd#8510 / #8535: a revert of a promoted replica, or of a managed
  // password to turn off, before any write.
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
  // go-to-k/cdkd#5640: an added or changed restore snapshot or point-in-time
  // key is refused before any change; a removed one changes nothing, and none
  // is ever sent. CloudFormation's handler calls such a change immutable and
  // REPLACES the instance (go-to-k/cdkd#7044), which `cdkd diff` now classifies
  // too (`replacement-rules/rds-immutability.ts`), so a template change takes
  // the stateful replacement guard and this refusal is reached only by a
  // `drift --revert`, a rollback, a value the diff could not resolve
  // (go-to-k/cdkd#7052) or a direct call. On an instance restored to a point in time, `SourceDBInstanceIdentifier`
  // names the restore's source, so a changed one is refused the same way
  // (`isSourceDBInstanceIdentifierMutable`), and so is an added or changed
  // `SourceDBClusterIdentifier`, which the restore never read
  // (`isSourceDBClusterIdentifierMutable`). A rollback replay or a
  // `drift --revert` restores the record the instance was created from, so it
  // sends nothing and records it as it is.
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
  // go-to-k/cdkd#6146: left unsent, so each keeps its previous NoEcho value MAC.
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
    // go-to-k/cdkd#5640: only the changed, new and removed volumes, as
    // CloudFormation was measured to send them (`./additional-storage-volumes.ts`).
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
    // go-to-k/cdkd#5640: an added or changed source is refused before any
    // change (CloudFormation replaces the instance, go-to-k/cdkd#7044, and the
    // diff now classifies that replacement, so a template change rarely reaches
    // here), unless the live instance already replicates the declared source (a
    // record that lacks it). A rollback replay or a `drift --revert` cannot
    // make an instance a replica again: it warns, leaves the source as it is
    // and records what the instance kept.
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
      // Every key added or changed must name what the instance replicates.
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

    // cfn-verdict: rds-instance-az-change (dated in scripts/cfn-verdicts.ts, #8006)
    // go-to-k/cdkd#5640: a zone ModifyDBInstance cannot apply is refused
    // before any change, as CloudFormation refuses the update. A rollback
    // replay hands over a STATE record the template cannot fix: it warns,
    // sends nothing for the zone either way, and records the zone the instance
    // kept (`effectiveProperties` below). A `drift --revert` bag IS the live
    // readback, so its zone is the one the instance already holds.
    //
    // The physical id is the template's DBInstanceIdentifier, which can be
    // secret-derived; after a rotation it is the PRE-rotation value this
    // deploy's masker never resolved, so it is paired with the recorded name
    // (go-to-k/cdkd#4339).
    const { mask: zoneMask } = withDerivedNameMasks(
      this.logger,
      createMaskedLogSinks(this.logger, context?.maskSecrets),
      [[previousProperties['DBInstanceIdentifier'], physicalId]]
    );
    const desiredZone = properties['AvailabilityZone'];
    // A rollback replay restoring a record that declared no zone restores
    // exactly that: CloudFormation reverts to the old model, and recording
    // the forward zone would make the old template's next deploy read as a
    // zone REMOVAL, refused.
    let zoneKept =
      context?.desiredFromAwsReadback === true ||
      (context?.replayingState === true && (desiredZone == null || desiredZone === '')) ||
      instanceAvailabilityZoneKept(properties, previousProperties);
    // A record can lack the zone the instance sits in (deployed while
    // `--prefer-sdk-route` kept the property out of the record, or a rollback
    // that recorded none): the zone the template declares is then no change
    // when the live instance already holds it. An unreadable instance keeps
    // the refusal.
    // The live read has more answers than the zone: the instance is gone
    // (deleted outside cdkd), or the read failed (a throttle, a missing
    // grant). The refusal names either, so neither reads as "the instance
    // is elsewhere".
    // Assigned inside the callbacks, so declared wide (no narrowing to 'read').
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
      zoneKept = liveZone === desiredZone;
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
    // go-to-k/cdkd#5640: a removed source promotes the replica before the
    // ModifyDBInstance, as CloudFormation's update handler does, carrying the
    // declared backup settings the promoted instance starts with. It runs
    // after every refusal above: a promotion cannot be undone, and the handler
    // refuses an immutable change before it promotes. An instance already
    // standalone (promoted outside cdkd, or by an earlier attempt of this
    // update) is not promoted again: RDS refuses that. A rollback replay never
    // promotes: a forward update could only have ADDED a source the live
    // instance already replicated, so the instance was a replica before that
    // deploy too; it warns and records the source the instance keeps.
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
        // The ModifyDBInstance below needs the promotion finished, so this
        // waits under --no-wait too.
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
    // #609 backfill — 6 mutable sibling props matching DBCluster.
    // StorageEncrypted + MasterUsername are create-only per AWS RDS docs
    // and intentionally NOT forwarded here; a template change to either
    // would CFn-replace the instance, which cdkd's diff layer schedules
    // independently. Wire-format flips: CFn `Port` → SDK `DBPortNumber`
    // (different field name on the Modify shape — AWS uses `Port` on
    // Create and `DBPortNumber` on Modify), CFn `VPCSecurityGroups` →
    // SDK `VpcSecurityGroupIds`. `EngineVersion` and
    // `AllowMajorVersionUpgrade` go out only when changed
    // (`instanceModifyBackfillMembers`, go-to-k/cdkd#2762).
    // #609 — `MasterUserSecret` `{ KmsKeyId }` → scalar
    // `MasterUserSecretKmsKeyId` (same flip as create()).
    const masterUserSecret = properties['MasterUserSecret'] as { KmsKeyId?: string } | undefined;
    // #5153: the managed-password settings ride only a credential change.
    const sendCredentialSettings = masterCredentialSettingsChanged(
      properties,
      previousProperties,
      context
    );
    // go-to-k/cdkd#5639 / #5640: the managed-password flag also rides a changed
    // MasterUserAuthenticationType; the KMS key does not.
    const sendManagedPasswordSetting = managedPasswordSettingRides(
      sendCredentialSettings,
      authenticationType
    );
    // go-to-k/cdkd#5640: a switch to password also carries the declared one.
    const instancePassword =
      masterUserPasswordToSend(properties, previousProperties, context) ??
      (passwordCompanion?.kind === 'password' ? passwordCompanion.password : undefined);
    // #1160 removal — ModifyDBInstance has merge semantics (an absent input
    // field means "no change"), so a property REMOVED from the template is
    // sent as its CFn reset value only where CloudFormation resets it, per
    // real A/Bs (#5004, #1160 comment 6401151077):
    //   * RESET: ManageMasterUserPassword (to false, `managedPasswordOnRemoval`).
    //     MaxAllocatedStorage (to the live allocated storage, which turns
    //     autoscaling off; `instanceModifyBackfillMembers`, go-to-k/cdkd#2762)
    //     is reset too, measured by the go-to-k/cdkd#7538 A/B.
    //   * KEPT (omitted = unchanged): DeletionProtection,
    //     EnableIAMDatabaseAuthentication, MonitoringInterval, EngineVersion,
    //     Port, PubliclyAccessible, AllocatedStorage, MonitoringRoleArn. The
    //     #2762 members are kept too, per the handler's `diff(previous,
    //     desired)`.
    // MasterUserSecret removed while the managed password stays on: the
    // credential gate re-sends ManageMasterUserPassword=true with no key.
    // CloudFormation sends neither, and the secret stays on its customer key
    // either way (#1160 comment 6484915102).
    // VPCSecurityGroups removed: CloudFormation sends the VPC's `default`
    // security group, alone and beside another change (#5542 A/B), so
    // `securityGroupsToSend` looks it up, as for a DB cluster.
    // DBInstanceClass is not required by the registry schema (no top-level
    // `required`), and a removal sends nothing: CloudFormation sends no class
    // either, and the update keeps the live one (same comment).
    const manageMasterUserPasswordOff = managedPasswordOnRemoval(properties, previousProperties);
    // go-to-k/cdkd#2762: the storage, backup, maintenance, Performance
    // Insights and other backfill members, AllocatedStorage and
    // EngineVersion, go out only when changed, as CloudFormation sends them.
    // AllocatedStorage used to be re-sent on every update, which RDS refuses
    // as a shrink once autoscaling (MaxAllocatedStorage) has grown the
    // instance past the template value; EngineVersion likewise, refused as
    // a downgrade once AWS had auto-upgraded the minor version.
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
    // #5194: a cluster change in the same deploy can leave this member not
    // `available` for a moment; only that refusal is waited out and resent.
    // go-to-k/cdkd#5640: the instance the accepted call returned, which tells a
    // processor change under way from none.
    let modified: DBInstance | undefined;
    await modifyDbInstanceWhenAvailable({
      send: async () => {
        const response = await this.getClient().send(
          new ModifyDBInstanceCommand({
            DBInstanceIdentifier: physicalId,
            DBInstanceClass: properties['DBInstanceClass'] as string | undefined,
            PubliclyAccessible: properties['PubliclyAccessible'] as boolean | undefined,
            ApplyImmediately: true,
            // AllocatedStorage is mutable on ModifyDBInstance (scale-up). AWS
            // rejects scale-down except in narrow cases; a changed value is
            // forwarded and AWS surfaces the rejection if any.
            ...backfillMembers,
            // Removal keeps the live value, as CFn does (#5004 A/B).
            DeletionProtection: properties['DeletionProtection'] as boolean | undefined,
            // #5467: an Engine change CloudFormation's handler applies in place
            // (aurora to aurora-mysql, oracle-se / oracle-se1 to oracle-se2, an
            // Oracle CDB conversion) carries the new Engine, as the handler
            // sends `engine(diff(previous, desired))`. Any other change
            // replaces (`dbInstanceEngineChangeReplaces`).
            ...(previousProperties['Engine'] !== properties['Engine'] &&
              dbInstanceEngineChangeIsInPlace(
                previousProperties['Engine'],
                properties['Engine']
              ) && {
                Engine: properties['Engine'] as string,
              }),
            ...(properties['Port'] !== undefined && {
              DBPortNumber: Number(properties['Port']),
            }),
            // #5153: only a changed password; any supplied one resets credentials.
            ...(instancePassword !== undefined && { MasterUserPassword: instancePassword }),
            ...(vpcSgIds !== undefined && { VpcSecurityGroupIds: vpcSgIds }),
            // #609 security-cluster backfill — 5 mutable via ModifyDBInstance.
            // `KmsKeyId` is intentionally NOT forwarded here (storage-encryption
            // key is immutable post-create; a template change replaces the
            // instance, which cdkd's diff layer schedules independently — same
            // treatment as StorageEncrypted / MasterUsername above).
            // go-to-k/cdkd#5640: also when a switch to password turns the
            // managed secret on (`passwordAuthenticationCompanion`).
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
            // Removal keeps the live interval, as CFn does (#5004 A/B).
            ...(properties['MonitoringInterval'] != null && {
              MonitoringInterval: Number(properties['MonitoringInterval']),
            }),
            // Removal keeps the live value, as CFn does (#5004 A/B).
            EnableIAMDatabaseAuthentication: properties['EnableIAMDatabaseAuthentication'] as
              | boolean
              | undefined,
            ...(logExportConfig !== undefined && {
              CloudwatchLogsExportConfiguration: logExportConfig,
            }),
            // go-to-k/cdkd#5640: a removed ProcessorFeatures sends nothing,
            // so the instance keeps its features, as under CloudFormation.
            ...processorMembers,
            ...(volumeChanges !== undefined && { AdditionalStorageVolumes: volumeChanges }),
            // go-to-k/cdkd#5640 / #8006: only a change sends either, the
            // authentication type beside the credential settings.
            ...(lifecycleSupport.value !== undefined && {
              EngineLifecycleSupport: lifecycleSupport.value,
            }),
            ...(authenticationType !== undefined && {
              MasterUserAuthenticationType: authenticationType,
            }),
          })
        );
        modified = response.DBInstance;
        return response;
      },
      readStatus: async () => (await this.describeDBInstance(physicalId))?.DBInstanceStatus,
      sleep: (ms) => this.sleep(ms),
      logger: this.logger,
      label: 'RDS DBInstance',
      logicalId,
      remainingMs: enclosingDeadlineRemainingMs(),
    });

    // go-to-k/cdkd#8006: only once the call carrying the reset was accepted.
    lifecycleSupport.warn();
    this.logger.debug(`Successfully updated DBInstance ${logicalId}`);

    // go-to-k/cdkd#5640: CloudFormation reports the update once no change is
    // pending; a later read of the old list would also be a phantom drift.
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
    // go-to-k/cdkd#5640: likewise a processor change, which restarts the
    // instance with the new features (`processorFeaturesSettled`).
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
    // go-to-k/cdkd#5640: likewise a volume change, which CloudFormation's
    // update waits out (a grow took ~17 minutes in the A/B).
    if (process.env['CDKD_NO_WAIT'] !== 'true' && volumeChanges !== undefined) {
      await this.waitForInstanceState(
        logicalId,
        physicalId,
        additionalStorageVolumesSettled(volumeChanges, modified),
        'additional storage volumes change'
      );
    }

    // go-to-k/cdkd#7006: a changed port, CA certificate or Multi-AZ setting
    // applies after ModifyDBInstance returns (a port change reboots the
    // instance), and until then the instance reports the old value, the new
    // one under PendingModifiedValues. CloudFormation reports the update once
    // nothing is pending, so a reader of `Endpoint.Port`,
    // `CertificateDetails.*` or `SecondaryAvailabilityZone` gets the new value.
    // An update changing none of them adds no call.
    // A CA change rotated without a restart is waited for only on an engine
    // version that rotates in place: one DescribeDBEngineVersions, made only
    // for such a change.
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

    // Describe to get updated attributes
    let described = await this.describeDBInstance(physicalId);
    // go-to-k/cdkd#2762: CloudFormation reboots after an update that leaves
    // the parameter group `pending-reboot`, which a changed group always
    // does; a group this update did not change but that already read
    // `pending-reboot` (a static parameter edited in it) is rebooted too, as
    // the handler checks on every update; one still `applying` that edit is
    // waited out first, as the handler's stabilization does.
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
        // go-to-k/cdkd#7399: a storage change in this update holds the
        // instance in `storage-optimization` for hours.
        true
      );
    }

    // go-to-k/cdkd#5640: after the ModifyDBInstance and its reboot, as
    // CloudFormation's update handler changes them. A malformed record only
    // misses detaches: the plan reads what is live.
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

    // go-to-k/cdkd#5640: after the roles, as CloudFormation's update handler
    // stops the previous replication and starts the desired one.
    await applyBackupReplication.call(
      this,
      logicalId,
      physicalId,
      replication,
      context?.desiredFromAwsReadback === true
    );

    // Apply tag diff using the instance ARN.
    if (described?.DBInstanceArn) {
      await this.applyTagDiff(
        described.DBInstanceArn,
        resourceType,
        logicalId,
        previousProperties['Tags'],
        properties['Tags']
      );
    }

    // go-to-k/cdkd#7006: under `--no-wait` the wait above is skipped, so what
    // the describe reports for a change still unapplied is the OLD value: it
    // is left absent, never recorded stale, and the same wait is handed to the
    // deploy. A reference to it then waits for the change and reads the
    // instance again, and a custom resource downstream waits before its
    // handler runs (go-to-k/cdkd#6940); a plain dependent does not.
    // A CA certificate rotated without a restart is never waited for, in
    // either mode: the certificate the instance reports is the one in use, so
    // it is recorded as read, as CloudFormation's GetAtt returns its live model.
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

    return {
      physicalId,
      wasReplaced: false,
      // Under `--no-wait` the describe can read the instance before RDS
      // starts the modification: its status is not the settled one. A waited
      // update can still read it `modifying` (most modifications finish after
      // ModifyDBInstance returns): then no `DBInstanceStatus` is recorded, a
      // reference to it in this deploy is refused (no re-read of a record
      // this deploy wrote), and the next deploy re-reads it.
      attributes: withoutUnappliedMovedAttributes(
        dbInstanceAttributes(described, { settled: !noWait }),
        unapplied
      ),
      // go-to-k/cdkd#7538: a replay that kept the live replication records it.
      ...(replication.kept === true
        ? {
            effectiveProperties: withKeptBackupReplication(
              effectiveProperties ?? properties,
              previousProperties
            ),
          }
        : effectiveProperties !== undefined && { effectiveProperties }),
    };
  } catch (error) {
    // go-to-k/cdkd#5640: the typed zone refusal reaches the deploy engine's
    // `--replace` fallback unwrapped.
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
