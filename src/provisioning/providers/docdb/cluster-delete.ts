import { joinUnlessDatabaseGone } from '../../confirm-delete-miss.js';
import { rethrowDeleteStarted } from '../../delete-started.js';
import {
  confirmBeforeResend,
  confirmRecordedIdentity,
  detachedBeforeRefusal,
  keepFlippedProtectionOff,
  type GlobalClusterDetachOptions,
} from '../../recorded-identity-read.js';
import { RecordedIdentityError } from '../../recorded-identity.js';
import type { DocDBProvider } from '../docdb-provider.js';
import { sdkWaitCapMs, withinEnclosingDeadlineMs } from '../../resource-timeout-registry.js';
import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import {
  DeleteDBClusterCommand,
  DescribeDBClusterSnapshotsCommand,
  ModifyDBClusterCommand,
  DescribeGlobalClustersCommand,
  RemoveFromGlobalClusterCommand,
  type GlobalClusterMember,
} from '@aws-sdk/client-docdb';
import {
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import {
  isModifyNotAvailableRefusal,
  modifyDbInstanceWhenAvailable,
} from '../db-instance-modify-retry.js';
import { markNotGone } from '../../not-gone.js';
import { markDeleteStarted, type DeleteProgress } from '../../delete-started.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { isDocDBNotFoundError } from '../docdb-shared.js';
import {
  deleteWithProtectionCompensation,
  observeThenDisableProtection,
  protectionFlipKey,
  rdsFamilyProtectionSite,
  type ProtectionFlipRecord,
  PROTECTION_FLIP_RETRY_WAIT_MS,
} from '../deletion-protection-compensation.js';
import {
  isDbClusterGone,
  joinsInFlightDelete,
  rdsFamilyClusterInFlightSite,
} from '../../final-snapshot/in-flight-delete.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import {
  docdbGlobalClusterId,
  DETACH_MAX_WAIT_MS,
  GLOBAL_CLUSTER_BUSY_MAX_WAIT_MS,
  TRANSIENT_DETACH_FAULTS,
  awsErrorName,
  GlobalClusterDetachError,
} from './shared.js';
import { failedReadNote, isTransientReadFailure, waitReads } from '../../status-read-again.js';
import { endWaitIfInterrupted } from '../../interrupt-watch.js';

export async function deleteDBCluster(
  this: DocDBProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  context?: DeleteContext
): Promise<void> {
  await deleteWithProtectionCompensation({
    registry: this.protectionFlips,
    key: protectionFlipKey(resourceType, physicalId, context?.expectedRegion),
    run: (flip) =>
      this.deleteDBClusterOnce(logicalId, physicalId, resourceType, properties, context, flip),
    compensation: {
      logicalId,
      physicalId,
      logger: this.logger,
      site: rdsFamilyProtectionSite({
        cliService: 'docdb',
        serviceLabel: 'DocDB',
        kind: 'cluster',
        physicalId,
        region: context?.expectedRegion,
        notFoundFault: 'DBClusterNotFoundFault',
        isNotFound: (error) => isDocDBNotFoundError(error, 'DBClusterNotFoundFault'),
      }),
      // The re-enable can hit the same busy window as the flip, so wait it out too.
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
          label: 'DocDB DBCluster',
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
  this: DocDBProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  context: DeleteContext | undefined,
  flip: ProtectionFlipRecord
): Promise<void> {
  this.logger.debug(`Deleting DocDB DBCluster ${logicalId}`);
  let detachedFrom: string | undefined;
  // Set once the detach is accepted, even if its wait fails: the cluster is no longer the recorded
  // global member.
  const progress: DeleteProgress = { stripped: false };

  try {
    const confirmIdentity = () =>
      confirmRecordedIdentity({
        label: 'DocDB DBCluster',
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
          // AWS refuses the flip while the cluster is in a transient status (`backing-up` right
          // after create).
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
              label: 'DocDB DBCluster',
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
          `Disabled DeletionProtection on DocDB DBCluster ${logicalId} before delete`
        );
      } catch (disableError) {
        if (disableError instanceof RecordedIdentityError) throw disableError;
        if (!isDocDBNotFoundError(disableError, 'DBClusterNotFoundFault')) {
          this.logger.debug(
            maskerOrIdentity(context?.maskSecrets)(
              `Could not disable deletion protection for DocDB DBCluster ${logicalId}: ${describeAwsFailure(disableError).detail}`
            )
          );
        }
      }
    }

    const globalClusterId = docdbGlobalClusterId(properties?.['GlobalClusterIdentifier']);
    if (globalClusterId !== undefined) {
      waited = true;
      detachedFrom = (await this.detachFromGlobalCluster(
        logicalId,
        physicalId,
        globalClusterId,
        {
          beforeDelete: true,
          removeProtection: context?.removeProtection === true,
          confirm: confirmIdentity,
        },
        progress,
        maskerOrIdentity(context?.maskSecrets)
      ))
        ? globalClusterId
        : undefined;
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
    // A joined delete is latched only once its wait confirms it, so a wrong join keeps the
    // protection restore.
    let joinedInFlight = false;
    try {
      if (finalSnapshotId && flip.flippedOffByThisRun && !flip.deleteAccepted) {
        await this.deleteAfterProtectionFlip(logicalId, physicalId, sendDelete);
      } else {
        await sendDelete();
      }
    } catch (deleteError) {
      // Never resend without the final snapshot: AWS accepts that while a delete is running.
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
            noun: 'DocDB DBCluster',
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
      this.logger.debug(safeMsg`DocDB DBCluster ${logicalId} is already deleting; waiting for it`);
    }
    if (!joinedInFlight) flip.deleteAccepted = true;
    // Do not log the snapshot identifier: it embeds the physical id, which may be secret-derived.
    if (finalSnapshotId) {
      this.logger.info(
        `Deleting DocDB DBCluster ${logicalId} with a final snapshot (DeletionPolicy: Snapshot)`
      );
    }

    this.logger.debug(`Successfully initiated deletion of DocDB DBCluster ${logicalId}`);

    await this.waitForClusterDeleted(logicalId, physicalId).catch(rethrowDeleteStarted);
    flip.deleteAccepted = true;
  } catch (error) {
    if (error instanceof RecordedIdentityError) {
      keepFlippedProtectionOff(flip, this.logger, 'DocDB DBCluster', logicalId);
      if (detachedFrom !== undefined)
        this.logger.warn(detachedBeforeRefusal('DocDB DBCluster', logicalId));
      throw error;
    }
    if (error instanceof GlobalClusterDetachError) {
      // `markNotGone`: an AWS "not found" here must not read as the cluster being gone. The detach
      // already retried.
      const detachFailure = markNotGone(
        markNonRetryable(
          new ProvisioningError(
            `Failed to delete DocDB DBCluster ${logicalId}: ${error.message}`,
            resourceType,
            logicalId,
            physicalId,
            error
          )
        )
      );
      throw progress.stripped ? markDeleteStarted(detachFailure) : detachFailure;
    }
    if (isDbClusterGone(error)) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      if (context?.failedCreateOrphan === true) {
        this.logger.info(
          safeMsg`  DocDB DB cluster ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
        );
      } else {
        this.logger.debug(`DocDB DBCluster ${logicalId} does not exist, skipping deletion`);
      }
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const detachedNote =
      detachedFrom !== undefined
        ? ' (it was already detached from its global cluster, and stays a standalone cluster)'
        : '';
    const failure = this.wrapDeleteError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete DocDB DBCluster ${logicalId}: ${text}${detachedNote}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    throw progress.stripped ? markDeleteStarted(failure) : failure;
  }
}

export function wrapGlobalClusterDetachError(
  this: DocDBProvider,
  error: unknown,
  mask: (text: string) => string,
  build: (text: string) => string
): GlobalClusterDetachError {
  const failure = describeAwsFailure(error);
  if (failure.redacted) this.logger.debug(mask(build(mask(failure.detail))));
  return new GlobalClusterDetachError(build(mask(failure.summary)));
}

/**
 * The detach is irreversible, so with `beforeDelete` a cluster still under deletion protection is
 * refused first. An update's detach does not check it.
 */
export async function detachFromGlobalCluster(
  this: DocDBProvider,
  logicalId: string,
  physicalId: string,
  globalClusterId: string,
  { beforeDelete, removeProtection, confirm }: GlobalClusterDetachOptions,
  progress: DeleteProgress,
  mask: (text: string) => string
): Promise<boolean> {
  const reads = waitReads(this.logger, `DocDB DBCluster ${logicalId}`, 'ends-on-interrupt', mask);
  let cluster = await this.describeDBCluster(physicalId);
  for (let i = 0; removeProtection && cluster?.DeletionProtection === true && i < 6; i++) {
    await this.sleep(5_000);
    const read = await reads.answer(() => this.describeDBCluster(physicalId));
    if (read) cluster = read.value;
  }
  if (cluster === undefined) return false;
  if (beforeDelete && cluster.DeletionProtection === true) {
    throw new GlobalClusterDetachError(
      safeMsg`${physicalId} has deletion protection on, so cdkd did not detach it from global cluster ${globalClusterId}; turn it off (${cdkdRemedy('cdkd destroy', '--remove-protection')} does) and re-run`
    );
  }
  const clusterArn = cluster.DBClusterArn;
  if (typeof clusterArn !== 'string' || clusterArn === '') {
    throw new GlobalClusterDetachError(
      safeMsg`could not read the ARN of ${physicalId} to detach it from global cluster ${globalClusterId}`
    );
  }

  const startTime = Date.now();
  // The wait must end inside the enclosing deadline: the protection flip may be down.
  const detachWaitMs = withinEnclosingDeadlineMs(
    sdkWaitCapMs('AWS::DocDB::DBCluster', DETACH_MAX_WAIT_MS)
  );
  let delay = 5_000;
  let unanswered: unknown;
  const backOff = async (): Promise<void> => {
    if (Date.now() - startTime >= detachWaitMs) {
      throw new GlobalClusterDetachError(
        safeMsg`timed out waiting for ${physicalId} to leave global cluster ${globalClusterId}${failedReadNote(unanswered) || reads.note()}`
      );
    }
    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  };
  // `undefined`: busy or throttled read, keep waiting. `[]`: the global cluster is gone.
  const readMembers = async (
    build: (text: string) => string
  ): Promise<GlobalClusterMember[] | undefined> => {
    unanswered = undefined;
    try {
      const response = await this.getClient().send(
        new DescribeGlobalClustersCommand({ GlobalClusterIdentifier: globalClusterId })
      );
      return response.GlobalClusters?.[0]?.GlobalClusterMembers ?? [];
    } catch (error) {
      const name = awsErrorName(error);
      if (name === 'GlobalClusterNotFoundFault') return [];
      if (TRANSIENT_DETACH_FAULTS.has(name) || isTransientReadFailure(error)) {
        endWaitIfInterrupted(`Global cluster detach of ${logicalId}`);
        unanswered = error;
        return undefined;
      }
      throw this.wrapGlobalClusterDetachError(error, mask, build);
    }
  };
  const isMember = async (build: (text: string) => string): Promise<boolean | undefined> => {
    const members = await readMembers(build);
    return members?.some((member) => member.DBClusterArn === clusterArn);
  };

  for (;;) {
    const members = await readMembers(
      (text) =>
        safeMsg`could not read whether ${physicalId} is a member of global cluster ${globalClusterId} (${text})`
    );
    if (members !== undefined) {
      const own = members.find((member) => member.DBClusterArn === clusterArn);
      // An interrupted run's detach leaves the cluster `modifying`: let it settle first.
      if (own === undefined) {
        for (let status = cluster.Status; status === 'modifying';) {
          await backOff();
          const read = await reads.answer(() => this.describeDBCluster(physicalId));
          if (read) status = read.value?.Status;
        }
        return false;
      }
      const others = members
        .filter((member) => member.DBClusterArn !== clusterArn)
        // The identifier, not the ARN: the ARN carries the account id.
        .map(
          (member) =>
            /^arn:[^:]*:rds:[^:]*:[^:]*:cluster:(.+)$/.exec(member.DBClusterArn ?? '')?.[1] ??
            '(unnamed)'
        );
      if (own.IsWriter === true && others.length > 0) {
        throw new GlobalClusterDetachError(
          safeMsg`${physicalId} is the primary of global cluster ${globalClusterId}, which still has other members (${others.join(', ')}); detach or delete them first, then re-run`
        );
      }
      break;
    }
    await backOff();
  }

  unanswered = undefined;
  let globalBusySince: number | undefined;
  for (;;) {
    // A detach cannot be undone, and the reads above took time.
    await confirm?.();
    throwIfDeadlineExpired();
    try {
      await this.getClient().send(
        new RemoveFromGlobalClusterCommand({
          GlobalClusterIdentifier: globalClusterId,
          DbClusterIdentifier: clusterArn,
        })
      );
      progress.stripped = true;
      this.logger.info(
        beforeDelete
          ? safeMsg`Detaching DocDB DBCluster ${logicalId} from global cluster ${globalClusterId} before the delete`
          : safeMsg`Detaching DocDB DBCluster ${logicalId} from global cluster ${globalClusterId}: GlobalClusterIdentifier was removed`
      );
      break;
    } catch (error) {
      const name = awsErrorName(error);
      if (name === 'GlobalClusterNotFoundFault') return false;
      // It was a member above, so an earlier send (an SDK replay) already detached it.
      if (name === 'DBClusterNotFoundFault') {
        progress.stripped = true;
        break;
      }
      if (name === 'InvalidGlobalClusterStateFault') {
        globalBusySince ??= Date.now();
        if (Date.now() - globalBusySince >= GLOBAL_CLUSTER_BUSY_MAX_WAIT_MS) {
          throw this.wrapGlobalClusterDetachError(
            error,
            mask,
            (text) =>
              safeMsg`detaching ${physicalId} from global cluster ${globalClusterId} failed (${text})`
          );
        }
      }
      if (!TRANSIENT_DETACH_FAULTS.has(name)) {
        throw this.wrapGlobalClusterDetachError(
          error,
          mask,
          (text) =>
            safeMsg`detaching ${physicalId} from global cluster ${globalClusterId} failed (${text})`
        );
      }
      await backOff();
    }
  }

  for (;;) {
    const stillMember = await isMember(
      (text) =>
        safeMsg`could not confirm ${physicalId} left global cluster ${globalClusterId} (${text})`
    );
    if (stillMember === false) {
      const read = await reads.answer(() => this.describeDBCluster(physicalId));
      const after = read?.value;
      if (read && after === undefined) return true;
      this.logger.debug(
        safeMsg`DocDB DBCluster ${physicalId} status after the detach: ${after?.Status}`
      );
      if (after?.Status === 'available') return true;
    }
    await backOff();
  }
}
