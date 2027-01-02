import { joinUnlessDatabaseGone } from '../../confirm-delete-miss.js';
import { rethrowDeleteStarted } from '../../delete-started.js';
import {
  DeleteDBInstanceCommand,
  DescribeDBSnapshotsCommand,
  ModifyDBInstanceCommand,
  type DBInstance,
} from '@aws-sdk/client-rds';
import {
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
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
import { confirmBeforeResend } from '../../recorded-identity-read.js';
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
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import {
  declaresBackupReplication,
  replicatedBackupsOf,
  replicatedBackupsWarning,
  type ReplicatedBackup,
} from './replicated-backups.js';
import {
  isDbInstanceGone,
  joinsInFlightDelete,
  type InFlightDeleteSite,
} from '../../final-snapshot/in-flight-delete.js';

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
          onInterrupt: 'finishes',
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
    const confirmIdentity = () =>
      readRecordedInstanceIdentity.call(this, logicalId, physicalId, resourceType, context);
    const identityRead = await confirmIdentity();
    // A wait before the delete leaves time for another resource to take the name.
    let waited = false;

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
          disable: async () => {
            waited = true;
            await modifyDbInstanceWhenAvailable({
              send: confirmBeforeResend(confirmIdentity, () =>
                this.getClient().send(
                  new ModifyDBInstanceCommand({
                    DBInstanceIdentifier: physicalId,
                    DeletionProtection: false,
                    ApplyImmediately: true,
                  })
                )
              ),
              readStatus: async () => (await this.describeDBInstance(physicalId))?.DBInstanceStatus,
              sleep: (ms) => this.sleep(ms),
              logger: this.logger,
              label: 'RDS DBInstance',
              logicalId,
              onInterrupt: 'ends-on-interrupt',
              remainingMs: enclosingDeadlineRemainingMs(),
              maxWaitMs: PROTECTION_FLIP_RETRY_WAIT_MS,
              command: 'destroy',
            });
          },
        });
        this.logger.debug(`Disabled DeletionProtection on DBInstance ${logicalId} before delete`);
      } catch (disableError) {
        if (disableError instanceof RecordedIdentityError) throw disableError;
        if (!this.isNotFoundError(disableError, 'DBInstanceNotFoundFault')) {
          this.logger.debug(
            maskerOrIdentity(context?.maskSecrets)(
              `Could not disable deletion protection for DBInstance ${logicalId}: ${describeAwsFailure(disableError).detail}`
            )
          );
        }
      }
    }

    // A cluster member takes no final snapshot, as in CFn: DeleteDBInstance rejects the parameter.
    let finalSnapshotId =
      properties?.['DBClusterIdentifier'] === undefined
        ? context?.finalSnapshotIdentifier
        : undefined;
    // RDS refuses a final snapshot of a read replica. If the live read fails, keep the snapshot so
    // delete fails closed.
    if (finalSnapshotId && declaredReplicaSource(properties) !== undefined) {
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
    // Read replicated backups before the delete: the instance lists them only while it exists.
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
    const sendDelete = async () => {
      if (flip.flippedOffByThisRun || waited) await confirmIdentity();
      throwIfDeadlineExpired();
      return this.getClient().send(
        new DeleteDBInstanceCommand({
          DBInstanceIdentifier: physicalId,
          ...(finalSnapshotId
            ? { SkipFinalSnapshot: false, FinalDBSnapshotIdentifier: finalSnapshotId }
            : { SkipFinalSnapshot: true }),
          ...deleteAutomatedBackupsInput(properties),
        })
      );
    };
    // Latch a joined delete only once its wait confirms it, so a wrong join keeps the protection
    // restore.
    let joinedInFlight = false;
    try {
      if (finalSnapshotId && flip.flippedOffByThisRun && !flip.deleteAccepted) {
        await this.deleteInstanceAfterProtectionFlip(logicalId, physicalId, sendDelete);
      } else {
        await sendDelete();
      }
    } catch (deleteError) {
      const site = dbInstanceInFlightSite.call(this, physicalId, resourceType);
      if (isDbInstanceGone(deleteError)) {
        await joinUnlessDatabaseGone(
          this,
          deleteError,
          {
            logicalId,
            physicalId,
            resourceType,
            noun: 'RDS DBInstance',
            deleteCall: 'DeleteDBInstance',
            readCall: 'DescribeDBInstances',
            readStatus: async () =>
              ((await confirmIdentity()) ?? (await this.describeDBInstance(physicalId)))
                ?.DBInstanceStatus,
            isNotFound: isDbInstanceGone,
            takesFinalSnapshot:
              finalSnapshotId === undefined
                ? undefined
                : () =>
                    joinsInFlightDelete(deleteError, finalSnapshotId, { ...site, faults: 'any' }),
          },
          context
        );
      } else if (!(await joinsInFlightDelete(deleteError, finalSnapshotId, site))) {
        throw deleteError;
      }
      joinedInFlight = true;
      this.logger.debug(safeMsg`DBInstance ${logicalId} is already deleting; waiting for it`);
    }
    if (!joinedInFlight) flip.deleteAccepted = true;
    // Do not log the snapshot identifier: it embeds the physical id, which may be secret-derived.
    if (finalSnapshotId) {
      this.logger.info(
        `Deleting DBInstance ${logicalId} with a final snapshot (DeletionPolicy: Snapshot)`
      );
    }

    this.logger.debug(`Successfully initiated deletion of DBInstance ${logicalId}`);

    await this.waitForInstanceDeleted(
      logicalId,
      physicalId,
      sdkWaitCapMs('AWS::RDS::DBInstance', RDS_DELETE_WAIT_MS)
    ).catch(rethrowDeleteStarted);
    flip.deleteAccepted = true;
    const left = replicatedBackupsWarning(logicalId, replicated, context?.maskSecrets);
    if (left !== undefined) this.logger.warn(left);
  } catch (error) {
    if (error instanceof RecordedIdentityError) {
      // Do not re-enable deletion protection here: it goes by name, and the instance under it is
      // not proven ours.
      if (flip.flippedOffByThisRun && !flip.deleteAccepted) {
        flip.flippedOffByThisRun = false;
        this.logger.warn(
          safeMsg`RDS DB instance ${logicalId}: this delete turned its deletion protection off, ` +
            `and cdkd did not turn it back on because it cannot confirm the RDS DB instance now under the ` +
            `name is the one it recorded; check the deletion protection of the one you keep.`
        );
      }
      throw error;
    }
    if (isDbInstanceGone(error)) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      if (context?.failedCreateOrphan === true) {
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
 * A second delete can fail with DBSnapshotAlreadyExists; describe may read available for 10-20 s
 * after AWS takes a delete.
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
        if (isDbInstanceGone(error)) return undefined;
        throw error;
      }
    },
    readSourceCreatedAt: async () => {
      try {
        return (await this.describeDBInstance(physicalId))?.InstanceCreateTime;
      } catch (error) {
        if (isDbInstanceGone(error)) return undefined;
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
 * Identifiers are reusable: verify the recorded DbiResourceId before any write, including the
 * protection flip.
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
