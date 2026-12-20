import {
  DeleteDBInstanceCommand,
  DescribeDBSnapshotsCommand,
  ModifyDBInstanceCommand,
  type DBInstance,
} from '@aws-sdk/client-rds';
import { enclosingDeadlineRemainingMs } from '../../../deployment/resource-deadline.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import {
  assertRecordedIdentity,
  recordedIdentityId,
  RecordedIdentityError,
} from '../../recorded-identity.js';
import { deniedIdentityReadRefusal } from '../../identity-read-denied.js';
import {
  deleteWithProtectionCompensation,
  observeThenDisableProtection,
  protectionFlipKey,
  rdsFamilyProtectionSite,
  type ProtectionFlipRecord,
  deleteAfterProtectionFlipWithFinalSnapshot,
  PROTECTION_FLIP_RETRY_WAIT_MS,
} from '../deletion-protection-compensation.js';
import { modifyDbInstanceWhenAvailable } from '../db-instance-modify-retry.js';
import type { RDSProvider } from '../rds-provider.js';
import { declaredReplicaSource, isLiveReadReplica } from './read-replica.js';
import { RDS_DELETE_WAIT_MS, deleteAutomatedBackupsInput } from './shared.js';
import { innerWaitCapMs } from '../../slow-cc-operation-timeouts.js';
import {
  declaresBackupReplication,
  replicatedBackupsOf,
  replicatedBackupsWarning,
  type ReplicatedBackup,
} from './replicated-backups.js';
import {
  joinsInFlightDelete,
  type InFlightDeleteSite,
} from '../../final-snapshot/in-flight-delete.js';

/** The compensation boundary for a DBInstance; see {@link deleteDBCluster}. */
export async function deleteDBInstance(
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  await deleteWithProtectionCompensation({
    registry: this.protectionFlips,
    key: protectionFlipKey(resourceType, physicalId, context?.expectedRegion),
    run: (flip) =>
      this.deleteDBInstanceOnce(logicalId, physicalId, resourceType, properties, context, flip),
    compensation: {
      logicalId,
      physicalId,
      logger: this.logger,
      site: rdsFamilyProtectionSite({
        cliService: 'rds',
        serviceLabel: 'RDS',
        kind: 'instance',
        physicalId,
        region: context?.expectedRegion,
        notFoundFault: 'DBInstanceNotFoundFault',
        isNotFound: (error) => this.isNotFoundError(error, 'DBInstanceNotFoundFault'),
      }),
      // go-to-k/cdkd#5639: as for a DB cluster.
      reEnable: async () => {
        await modifyDbInstanceWhenAvailable({
          send: () =>
            this.getClient().send(
              new ModifyDBInstanceCommand({
                DBInstanceIdentifier: physicalId,
                DeletionProtection: true,
                ApplyImmediately: true,
              })
            ),
          readStatus: async () => (await this.describeDBInstance(physicalId))?.DBInstanceStatus,
          sleep: (ms) => this.sleep(ms),
          logger: this.logger,
          label: 'RDS DBInstance',
          logicalId,
          remainingMs: enclosingDeadlineRemainingMs(),
          maxWaitMs: PROTECTION_FLIP_RETRY_WAIT_MS,
          command: 'destroy',
        });
      },
    },
  });
}

export async function deleteDBInstanceOnce(
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  context: DeleteContext | undefined,
  flip: ProtectionFlipRecord
): Promise<void> {
  this.logger.debug(`Deleting DBInstance ${logicalId}`);

  try {
    // go-to-k/cdkd#6655 (D1): with a `DbiResourceId` recorded, the instance
    // under the identifier must be the one cdkd created, checked before the
    // protection flip or the delete. Its describe is reused below.
    const identityRead = await readRecordedInstanceIdentity.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      context
    );

    // `--remove-protection`: flip DeletionProtection off in-place
    // before delete. Idempotent — RDS accepts the call when protection
    // is already disabled. Non-fatal: log at debug if the flip-off
    // errors (e.g. NotFound) so the actual delete still proceeds. The
    // pre-flip readback is what lets a terminal failure restore ONLY a
    // guard this run turned off (issue #2204).
    if (context?.removeProtection === true) {
      try {
        await observeThenDisableProtection({
          flip,
          logger: this.logger,
          physicalId,
          mask: context?.maskSecrets,
          guardName: 'DeletionProtection',
          observe: async () =>
            (identityRead ?? (await this.describeDBInstance(physicalId)))?.DeletionProtection ===
            true,
          // go-to-k/cdkd#5639: as for a DB cluster, a refusal of the flip
          // as not `available` is waited out and resent.
          disable: async () => {
            await modifyDbInstanceWhenAvailable({
              send: () =>
                this.getClient().send(
                  new ModifyDBInstanceCommand({
                    DBInstanceIdentifier: physicalId,
                    DeletionProtection: false,
                    ApplyImmediately: true,
                  })
                ),
              readStatus: async () => (await this.describeDBInstance(physicalId))?.DBInstanceStatus,
              sleep: (ms) => this.sleep(ms),
              logger: this.logger,
              label: 'RDS DBInstance',
              logicalId,
              remainingMs: enclosingDeadlineRemainingMs(),
              maxWaitMs: PROTECTION_FLIP_RETRY_WAIT_MS,
              command: 'destroy',
            });
          },
        });
        this.logger.debug(`Disabled DeletionProtection on DBInstance ${logicalId} before delete`);
      } catch (disableError) {
        if (!this.isNotFoundError(disableError, 'DBInstanceNotFoundFault')) {
          this.logger.debug(
            maskerOrIdentity(context?.maskSecrets)(
              `Could not disable deletion protection for DBInstance ${logicalId}: ${describeAwsFailure(disableError).detail}`
            )
          );
        }
      }
    }

    // `DeletionPolicy: Snapshot` (issue #1352): the destroy call sites pass
    // `finalSnapshotIdentifier`; flip the delete to the atomic
    // final-snapshot form. CFn nuance: a cluster-member instance
    // (`DBClusterIdentifier` present) is deleted WITHOUT a final snapshot
    // even under `Snapshot` — cluster-level snapshots cover it, and the
    // instance-level DeleteDBInstance would reject the parameter anyway.
    let finalSnapshotId =
      properties?.['DBClusterIdentifier'] === undefined
        ? context?.finalSnapshotIdentifier
        : undefined;
    // go-to-k/cdkd#5640: likewise a read replica, as CloudFormation's delete
    // handler skips the snapshot for one (RDS refuses FinalDBSnapshotIdentifier
    // there; the source keeps the data). Read live, and only for a record
    // declaring a source (an instance's or a Multi-AZ DB cluster's), so a standalone delete pays no extra call. A record
    // that lacks it over a live replica (a `cdkd import` of a replica whose
    // template omits the source) keeps the snapshot, which RDS refuses: the
    // delete fails closed, no data lost. A replica promoted outside cdkd holds
    // its own data now and keeps the snapshot; an unreadable instance keeps it
    // too, so RDS refuses rather than a standalone instance losing its
    // snapshot.
    if (finalSnapshotId && declaredReplicaSource(properties) !== undefined) {
      // The identity describe, when one was made: the flip in between changes
      // no replica membership.
      const live =
        identityRead ??
        (await this.describeDBInstance(physicalId).catch((err: unknown) => {
          this.logger.debug(
            maskerOrIdentity(context?.maskSecrets)(
              safeMsg`Could not read whether DBInstance ${logicalId} is a read replica: ${describeAwsFailure(err).detail}`
            )
          );
          return undefined;
        }));
      if (isLiveReadReplica(live)) {
        finalSnapshotId = undefined;
        this.logger.info(
          safeMsg`Deleting DBInstance ${logicalId} without a final snapshot: it is a read replica, whose DeletionPolicy CloudFormation ignores`
        );
      }
    }
    // go-to-k/cdkd#8546: the replicated automated backups the delete leaves,
    // read before it (the instance lists them only while it exists). The
    // identity describe is reused; a separate one only for a record that
    // declares a replication region, so an ordinary delete pays nothing.
    let replicated: ReplicatedBackup[] = [];
    try {
      const described =
        identityRead ??
        (declaresBackupReplication(properties)
          ? await this.describeDBInstance(physicalId)
          : undefined);
      replicated = replicatedBackupsOf(described);
    } catch (readError) {
      this.logger.debug(
        safeMsg`Could not read the replicated backups of DBInstance ${logicalId}: ${describeAwsFailure(readError).summary}`
      );
    }
    // Issue #5155: as on the DBCluster delete above.
    const sendDelete = () =>
      this.getClient().send(
        new DeleteDBInstanceCommand({
          DBInstanceIdentifier: physicalId,
          ...(finalSnapshotId
            ? { SkipFinalSnapshot: false, FinalDBSnapshotIdentifier: finalSnapshotId }
            : { SkipFinalSnapshot: true }),
          ...deleteAutomatedBackupsInput(properties),
        })
      );
    // go-to-k/cdkd#7933: a joined delete is latched only once its wait
    // confirms it, so a wrong join keeps the protection restore.
    let joinedInFlight = false;
    try {
      if (finalSnapshotId && flip.flippedOffByThisRun && !flip.deleteAccepted) {
        // Issue #5184: waits, then retries a delete AWS refuses as not `available`.
        await this.deleteInstanceAfterProtectionFlip(logicalId, physicalId, sendDelete);
      } else {
        await sendDelete();
      }
    } catch (deleteError) {
      // go-to-k/cdkd#7933: a delete already under way (an earlier attempt
      // whose wait failed) is waited on, not failed; under a final snapshot
      // only when it is taking cdkd's snapshot of this instance.
      if (
        !(await joinsInFlightDelete(
          deleteError,
          finalSnapshotId,
          dbInstanceInFlightSite.call(this, physicalId, resourceType)
        ))
      ) {
        throw deleteError;
      }
      joinedInFlight = true;
      this.logger.debug(safeMsg`DBInstance ${logicalId} is already deleting; waiting for it`);
    }
    // AWS took the delete: see `deleteDBClusterOnce`.
    if (!joinedInFlight) flip.deleteAccepted = true;
    // Not the identifier: it embeds the physical id, which may be secret-derived
    // (#4111). It is `<sanitized physical id>-final-<UTC timestamp>` (docs/cli-destroy.md).
    if (finalSnapshotId) {
      this.logger.info(
        `Deleting DBInstance ${logicalId} with a final snapshot (DeletionPolicy: Snapshot)`
      );
    }

    this.logger.debug(`Successfully initiated deletion of DBInstance ${logicalId}`);

    // Wait for instance to be fully deleted
    await this.waitForInstanceDeleted(
      logicalId,
      physicalId,
      // go-to-k/cdkd#8728: an explicit larger --resource-timeout raises it.
      innerWaitCapMs('AWS::RDS::DBInstance', 'DELETE', RDS_DELETE_WAIT_MS)
    );
    flip.deleteAccepted = true;
    const left = replicatedBackupsWarning(logicalId, replicated, context?.maskSecrets);
    if (left !== undefined) this.logger.warn(left);
  } catch (error) {
    // go-to-k/cdkd#6655: the identity refusals, already worded (no AWS text) and marked.
    if (error instanceof RecordedIdentityError) {
      // Raised before any write. A deletion-protection flip an EARLIER
      // attempt made (latched on the record) is not put back: the
      // compensation re-enables BY NAME, and the resource under the name is
      // not proven ours -- another one (a mismatch), or unconfirmed (an
      // answer without the id). Said instead, so the stripped guard is not
      // silent (#1978 / #2204). No value is printed.
      if (flip.flippedOffByThisRun && !flip.deleteAccepted) {
        flip.flippedOffByThisRun = false;
        this.logger.warn(
          safeMsg`RDS DB instance ${logicalId}: an earlier attempt of this delete turned its deletion protection off, ` +
            `and cdkd did not turn it back on because it cannot confirm the RDS DB instance now under the ` +
            `name is the one it recorded; check the deletion protection of the one you keep.`
        );
      }
      throw error;
    }
    if (this.isNotFoundError(error, 'DBInstanceNotFoundFault')) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      if (context?.failedCreateOrphan === true) {
        // go-to-k/cdkd#4606: a journaled orphan already gone settles with
        // exit 0, so say so once. Masked by the caller's printing bag.
        this.logger.info(
          safeMsg`  RDS DB instance ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
        );
      } else {
        this.logger.debug(`DBInstance ${logicalId} does not exist, skipping deletion`);
      }
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapDeleteError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete DBInstance ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

/**
 * go-to-k/cdkd#7933: the DB instance's reads for `joinsInFlightDelete`.
 * Measured on #7933: a second delete is refused with `InvalidDBInstanceState`,
 * or with `DBSnapshotAlreadyExists` when it names the same final snapshot
 * (also after the instance is gone); the describe can read `available` or
 * `backing-up` for 10-20 s after AWS took the first delete.
 */
export function dbInstanceInFlightSite(
  this: RDSProvider,
  physicalId: string,
  resourceType: string
): InFlightDeleteSite {
  return {
    sourceId: physicalId,
    resourceType,
    faults: ['InvalidDBInstanceStateFault', 'DBSnapshotAlreadyExistsFault'],
    deletingStatuses: ['deleting'],
    laggingStatuses: ['available', 'backing-up'],
    sleep: (ms) => this.sleep(ms),
    readStatus: async () => {
      try {
        const instance = await this.describeDBInstance(physicalId);
        return instance === undefined ? 'unknown' : (instance.DBInstanceStatus ?? 'unknown');
      } catch (error) {
        if (this.isNotFoundError(error, 'DBInstanceNotFoundFault')) return undefined;
        throw error;
      }
    },
    readSourceCreatedAt: async () => {
      try {
        return (await this.describeDBInstance(physicalId))?.InstanceCreateTime;
      } catch (error) {
        if (this.isNotFoundError(error, 'DBInstanceNotFoundFault')) return undefined;
        throw error;
      }
    },
    listSnapshots: async (marker) => {
      const response = await this.getClient().send(
        new DescribeDBSnapshotsCommand({
          DBInstanceIdentifier: physicalId,
          ...(marker !== undefined ? { Marker: marker } : {}),
        })
      );
      return {
        snapshots: (response.DBSnapshots ?? []).map((s) => ({
          id: s.DBSnapshotIdentifier,
          status: s.Status,
          sourceCreatedAt: s.InstanceCreateTime,
        })),
        marker: response.Marker,
      };
    },
  };
}

/**
 * Issues #5155 / #5184: the final-snapshot delete after a `--remove-protection`
 * flip (deleteAfterProtectionFlipWithFinalSnapshot owns the wait, the retry
 * and their bounds).
 */
export async function deleteInstanceAfterProtectionFlip(
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  send: () => Promise<unknown>
): Promise<void> {
  await deleteAfterProtectionFlipWithFinalSnapshot({
    stateFault: 'InvalidDBInstanceStateFault',
    send,
    noun: 'instance',
    label: 'DBInstance',
    logicalId,
    read: async () => {
      const current = await this.describeDBInstance(physicalId);
      return current === undefined
        ? undefined
        : { deletionProtection: current.DeletionProtection, status: current.DBInstanceStatus };
    },
    sleep: (ms) => this.sleep(ms),
    logger: this.logger,
    remainingMs: enclosingDeadlineRemainingMs(),
  });
}

/**
 * go-to-k/cdkd#6655 (D1): a DB instance delete addresses the instance BY
 * IDENTIFIER, and an identifier freed by a delete can be taken again by
 * another instance. With a `DbiResourceId` recorded, one
 * `DescribeDBInstances` must answer with it, or the delete is refused
 * (`RecordedIdentityMismatchError`) before any write: no protection flip,
 * no `DeleteDBInstance`, no final snapshot. Returns that describe (the
 * latest, after a mismatch's re-read) for the delete's own reads to reuse.
 *
 * No usable `DbiResourceId` recorded (a legacy, masked or secret-reference
 * value): `undefined` with NO read, the by-identifier delete as before. The
 * not-found fault propagates to the delete's idempotent not-found path; a
 * denied read is the non-retryable `deniedIdentityReadRefusal`; any other
 * failure to the retry classifiers. A response with no instance of
 * this identifier carries no id, and refuses (`assertRecordedIdentity`).
 */
export async function readRecordedInstanceIdentity(
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context: DeleteContext | undefined
): Promise<DBInstance | undefined> {
  if (recordedIdentityId(resourceType, context) === undefined) return undefined;
  const read = async (): Promise<DBInstance | undefined> => {
    let instance: DBInstance | undefined;
    try {
      instance = await this.describeDBInstance(physicalId);
    } catch (error) {
      // go-to-k/cdkd#6655: a denied read refuses, non-retryably, naming the
      // permission; every other failure keeps its path.
      throw (
        deniedIdentityReadRefusal(error, {
          label: 'RDS DB instance',
          permission: 'rds:DescribeDBInstances',
          resourceType,
          logicalId,
          physicalId,
          context,
        }) ?? error
      );
    }
    return instance?.DBInstanceIdentifier?.toLowerCase() === physicalId.toLowerCase()
      ? instance
      : undefined;
  };
  let latest = await read();
  await assertRecordedIdentity({
    label: 'RDS DB instance',
    replacedBy:
      'an RDS blue/green switchover, or a restore from a snapshot or to a point in time under the same identifier',
    resourceType,
    logicalId,
    physicalId,
    liveId: latest?.DbiResourceId,
    reread: async () => {
      latest = await read();
      return latest?.DbiResourceId;
    },
    context,
  });
  return latest;
}
