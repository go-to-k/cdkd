import { joinUnlessDatabaseGone } from '../../confirm-delete-miss.js';
import { rethrowDeleteStarted } from '../../delete-started.js';
import {
  confirmBeforeResend,
  confirmRecordedIdentity,
  keepFlippedProtectionOff,
} from '../../recorded-identity-read.js';
import { RecordedIdentityError } from '../../recorded-identity.js';
import type { NeptuneProvider } from '../neptune-provider.js';
import {
  DeleteDBClusterCommand,
  DescribeDBClusterSnapshotsCommand,
  ModifyDBClusterCommand,
} from '@aws-sdk/client-neptune';
import {
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import {
  isModifyNotAvailableRefusal,
  modifyDbInstanceWhenAvailable,
} from '../db-instance-modify-retry.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  deleteWithProtectionCompensation,
  observeThenDisableProtection,
  protectionFlipKey,
  rdsFamilyProtectionSite,
  type ProtectionFlipRecord,
  deleteAfterProtectionFlipWithFinalSnapshot,
  PROTECTION_FLIP_RETRY_WAIT_MS,
} from '../deletion-protection-compensation.js';
import {
  isDbClusterGone,
  joinsInFlightDelete,
  rdsFamilyClusterInFlightSite,
} from '../../final-snapshot/in-flight-delete.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';

export async function deleteDBCluster(
  this: NeptuneProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  await deleteWithProtectionCompensation({
    registry: this.protectionFlips,
    key: protectionFlipKey(resourceType, physicalId, context?.expectedRegion),
    run: (flip) => this.deleteDBClusterOnce(logicalId, physicalId, resourceType, context, flip),
    compensation: {
      logicalId,
      physicalId,
      logger: this.logger,
      site: rdsFamilyProtectionSite({
        cliService: 'neptune',
        serviceLabel: 'Neptune',
        kind: 'cluster',
        physicalId,
        region: context?.expectedRegion,
        notFoundFault: 'DBClusterNotFoundFault',
        isNotFound: (error) => this.isNotFoundError(error, 'DBClusterNotFoundFault'),
      }),
      reEnable: async () => {
        await modifyDbInstanceWhenAvailable({
          send: () =>
            this.getClient().send(
              new ModifyDBClusterCommand({
                DBClusterIdentifier: physicalId,
                DeletionProtection: true,
                ApplyImmediately: true,
              })
            ),
          readStatus: async () => (await this.describeDBCluster(physicalId))?.Status,
          sleep: (ms) => this.sleep(ms),
          logger: this.logger,
          label: 'Neptune DBCluster',
          subject: 'cluster',
          isRefusal: isModifyNotAvailableRefusal,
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

export async function deleteDBClusterOnce(
  this: NeptuneProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context: DeleteContext | undefined,
  flip: ProtectionFlipRecord
): Promise<void> {
  this.logger.debug(`Deleting Neptune DBCluster ${logicalId}`);

  try {
    const confirmIdentity = () =>
      confirmRecordedIdentity({
        label: 'Neptune DBCluster',
        permission: 'rds:DescribeDBClusters',
        replacedBy: 'a restore from a snapshot or to a point in time under the same identifier',
        resourceType,
        logicalId,
        physicalId,
        context,
        read: () => this.describeDBCluster(physicalId),
        identityOf: (cluster) => cluster?.DbClusterResourceId,
      });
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
            (identityRead ?? (await this.describeDBCluster(physicalId)))?.DeletionProtection ===
            true,
          disable: async () => {
            waited = true;
            await modifyDbInstanceWhenAvailable({
              send: confirmBeforeResend(confirmIdentity, () =>
                this.getClient().send(
                  new ModifyDBClusterCommand({
                    DBClusterIdentifier: physicalId,
                    DeletionProtection: false,
                    ApplyImmediately: true,
                  })
                )
              ),
              readStatus: async () => (await this.describeDBCluster(physicalId))?.Status,
              sleep: (ms) => this.sleep(ms),
              logger: this.logger,
              label: 'Neptune DBCluster',
              subject: 'cluster',
              isRefusal: isModifyNotAvailableRefusal,
              logicalId,
              onInterrupt: 'ends-on-interrupt',
              remainingMs: enclosingDeadlineRemainingMs(),
              maxWaitMs: PROTECTION_FLIP_RETRY_WAIT_MS,
              command: 'destroy',
            });
          },
        });
        this.logger.debug(
          `Disabled DeletionProtection on Neptune DBCluster ${logicalId} before delete`
        );
      } catch (disableError) {
        if (disableError instanceof RecordedIdentityError) throw disableError;
        if (!this.isNotFoundError(disableError, 'DBClusterNotFoundFault')) {
          this.logger.debug(
            maskerOrIdentity(context?.maskSecrets)(
              `Could not disable deletion protection for Neptune DBCluster ${logicalId}: ${describeAwsFailure(disableError).detail}`
            )
          );
        }
      }
    }

    const finalSnapshotId = context?.finalSnapshotIdentifier;
    // A final snapshot needs `available`, which the protection flip briefly takes away.
    const sendDelete = async () => {
      if (flip.flippedOffByThisRun || waited) await confirmIdentity();
      throwIfDeadlineExpired();
      return this.getClient().send(
        new DeleteDBClusterCommand({
          DBClusterIdentifier: physicalId,
          ...(finalSnapshotId
            ? { SkipFinalSnapshot: false, FinalDBSnapshotIdentifier: finalSnapshotId }
            : { SkipFinalSnapshot: true }),
        })
      );
    };
    // A joined delete counts as accepted only once its wait confirms it, so a wrong join still
    // restores protection.
    let joinedInFlight = false;
    try {
      if (finalSnapshotId && flip.flippedOffByThisRun && !flip.deleteAccepted) {
        await this.deleteAfterProtectionFlip(logicalId, physicalId, sendDelete);
      } else {
        await sendDelete();
      }
    } catch (deleteError) {
      // Never resend a delete without the final snapshot: AWS accepts that while a snapshot delete
      // is running.
      const site = rdsFamilyClusterInFlightSite({
        physicalId,
        resourceType,
        describe: () => this.describeDBCluster(physicalId),
        isNotFound: isDbClusterGone,
        describeSnapshots: (marker) =>
          this.getClient().send(
            new DescribeDBClusterSnapshotsCommand({
              DBClusterIdentifier: physicalId,
              ...(marker !== undefined ? { Marker: marker } : {}),
            })
          ),
        sleep: (ms) => this.sleep(ms),
      });
      if (isDbClusterGone(deleteError)) {
        await joinUnlessDatabaseGone(
          this,
          deleteError,
          {
            logicalId,
            physicalId,
            resourceType,
            noun: 'Neptune DBCluster',
            deleteCall: 'DeleteDBCluster',
            readCall: 'DescribeDBClusters',
            readStatus: async () =>
              ((await confirmIdentity()) ?? (await this.describeDBCluster(physicalId)))?.Status,
            isNotFound: isDbClusterGone,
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
      this.logger.debug(
        safeMsg`Neptune DBCluster ${logicalId} is already deleting; waiting for it`
      );
    }
    if (!joinedInFlight) flip.deleteAccepted = true;
    // Do not log the final snapshot identifier: it embeds the physical id, which may be
    // secret-derived.
    if (finalSnapshotId) {
      this.logger.info(
        `Deleting Neptune DBCluster ${logicalId} with a final snapshot (DeletionPolicy: Snapshot)`
      );
    }

    this.logger.debug(`Successfully initiated deletion of Neptune DBCluster ${logicalId}`);

    await this.waitForClusterDeleted(logicalId, physicalId).catch(rethrowDeleteStarted);
    flip.deleteAccepted = true;
  } catch (error) {
    if (error instanceof RecordedIdentityError) {
      keepFlippedProtectionOff(flip, this.logger, 'Neptune DBCluster', logicalId);
      throw error;
    }
    if (isDbClusterGone(error)) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      if (context?.failedCreateOrphan === true) {
        this.logger.info(
          safeMsg`  Neptune DB cluster ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
        );
      } else {
        this.logger.debug(`Neptune DBCluster ${logicalId} does not exist, skipping deletion`);
      }
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapDeleteError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete Neptune DBCluster ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function deleteAfterProtectionFlip(
  this: NeptuneProvider,
  logicalId: string,
  physicalId: string,
  send: () => Promise<unknown>
): Promise<void> {
  await deleteAfterProtectionFlipWithFinalSnapshot({
    stateFault: 'InvalidDBClusterStateFault',
    send,
    noun: 'cluster',
    label: 'Neptune DBCluster',
    logicalId,
    read: async () => {
      const current = await this.describeDBCluster(physicalId);
      return current === undefined
        ? undefined
        : { deletionProtection: current.DeletionProtection, status: current.Status };
    },
    sleep: (ms) => this.sleep(ms),
    logger: this.logger,
    remainingMs: enclosingDeadlineRemainingMs(),
  });
}
