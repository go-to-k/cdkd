import { joinUnlessDatabaseGone } from '../../confirm-delete-miss.js';
import { rethrowDeleteStarted } from '../../delete-started.js';
import {
  type DBCluster,
  DeleteDBClusterCommand,
  DescribeDBClusterSnapshotsCommand,
  ModifyDBClusterCommand,
  DescribeGlobalClustersCommand,
  RemoveFromGlobalClusterCommand,
} from '@aws-sdk/client-rds';
import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import {
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markDeleteStarted, type DeleteProgress } from '../../delete-started.js';
import { markNotGone } from '../../not-gone.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import {
  assertRecordedIdentity,
  recordedIdentityId,
  RecordedIdentityError,
} from '../../recorded-identity.js';
import {
  confirmBeforeResend,
  detachedBeforeRefusal,
  type GlobalClusterDetachOptions,
} from '../../recorded-identity-read.js';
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
import {
  isDbClusterGone,
  joinsInFlightDelete,
  rdsFamilyClusterInFlightSite,
} from '../../final-snapshot/in-flight-delete.js';
import { modifyDbInstanceWhenAvailable } from '../db-instance-modify-retry.js';
import type { RDSProvider } from '../rds-provider.js';
import { isClusterBusyRefusal } from './cluster-members.js';
import {
  ExpressWriterRefusal,
  deleteExpressWriter,
  expressConfigurationFlag,
  recordedExpressWriterId,
} from './express-writer.js';
import { isRestoredRecord, recordedCreateOnlyDropsOf } from './cluster-restore.js';
import { restoredOutsideGlobalCluster } from './cluster-global-membership.js';
import { sdkWaitCapMs, withinEnclosingDeadlineMs } from '../../resource-timeout-registry.js';
import {
  RDS_DELETE_WAIT_MS,
  deleteAutomatedBackupsInput,
  recordedGlobalClusterIdentifier,
  TRANSIENT_DETACH_FAULTS,
  awsErrorName,
  GlobalClusterDetachError,
} from './shared.js';
import { failedReadNote, isTransientReadFailure, waitReads } from '../../status-read-again.js';
import { endWaitIfInterrupted } from '../../interrupt-watch.js';

export async function deleteDBCluster(
  this: RDSProvider,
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
        cliService: 'rds',
        serviceLabel: 'RDS',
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
          label: 'RDS DBCluster',
          subject: 'cluster',
          isRefusal: isClusterBusyRefusal,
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
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  context: DeleteContext | undefined,
  flip: ProtectionFlipRecord
): Promise<void> {
  this.logger.debug(`Deleting DBCluster ${logicalId}`);
  let detachedFrom: string | undefined;
  const progress: DeleteProgress = { stripped: false };

  try {
    // Verify the recorded DBClusterResourceId before any write: the identifier may now belong to
    // another cluster.
    const confirmIdentity = () =>
      readRecordedClusterIdentity.call(this, logicalId, physicalId, resourceType, context);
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
              label: 'RDS DBCluster',
              subject: 'cluster',
              isRefusal: isClusterBusyRefusal,
              logicalId,
              onInterrupt: 'ends-on-interrupt',
              remainingMs: enclosingDeadlineRemainingMs(),
              maxWaitMs: PROTECTION_FLIP_RETRY_WAIT_MS,
              command: 'destroy',
            });
          },
        });
        this.logger.debug(`Disabled DeletionProtection on DBCluster ${logicalId} before delete`);
      } catch (disableError) {
        if (disableError instanceof RecordedIdentityError) throw disableError;
        if (!this.isNotFoundError(disableError, 'DBClusterNotFoundFault')) {
          this.logger.debug(
            maskerOrIdentity(context?.maskSecrets)(
              `Could not disable deletion protection for DBCluster ${logicalId}: ${describeAwsFailure(disableError).detail}`
            )
          );
        }
      }
    }

    const acceptedDrops = recordedCreateOnlyDropsOf(context);
    const restored = isRestoredRecord(properties, acceptedDrops);
    const globalClusterId = recordedGlobalClusterIdentifier(properties);
    if (globalClusterId !== undefined) waited = true;
    if (
      globalClusterId !== undefined &&
      !(await restoredOutsideGlobalCluster.call(
        this,
        properties,
        physicalId,
        globalClusterId,
        acceptedDrops
      ))
    ) {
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

    // Never delete a writer cdkd did not create: restored records without a writer id, or a
    // dropped WithExpressConfiguration.
    const recordedWriterId = recordedExpressWriterId(context?.recordedAttributes);
    if (
      !(restored && recordedWriterId === undefined) &&
      !acceptedDrops.has('WithExpressConfiguration') &&
      expressConfigurationFlag(properties?.['WithExpressConfiguration']) === true
    ) {
      const current = waited ? await confirmIdentity() : identityRead;
      throwIfDeadlineExpired();
      waited = true;
      const writerDeleted = await deleteExpressWriter.call(
        this,
        logicalId,
        physicalId,
        current ?? (await this.describeDBCluster(physicalId)),
        recordedWriterId,
        flip.flippedOffByThisRun,
        maskerOrIdentity(context?.maskSecrets)
      );
      if (writerDeleted) progress.stripped = true;
    }

    const finalSnapshotId = context?.finalSnapshotIdentifier;
    // A final snapshot needs `available`, which the protection flip briefly removes; never wait
    // once AWS accepted the delete.
    const sendDelete = async () => {
      if (flip.flippedOffByThisRun || waited) await confirmIdentity();
      throwIfDeadlineExpired();
      return this.getClient().send(
        new DeleteDBClusterCommand({
          DBClusterIdentifier: physicalId,
          ...(finalSnapshotId
            ? { SkipFinalSnapshot: false, FinalDBSnapshotIdentifier: finalSnapshotId }
            : { SkipFinalSnapshot: true }),
          ...deleteAutomatedBackupsInput(properties),
        })
      );
    };
    // Latch a joined delete as accepted only after its wait succeeds, so a wrong join still
    // restores protection.
    let joinedInFlight = false;
    try {
      if (finalSnapshotId && flip.flippedOffByThisRun && !flip.deleteAccepted) {
        await this.deleteAfterProtectionFlip(logicalId, physicalId, sendDelete);
      } else {
        await sendDelete();
      }
    } catch (deleteError) {
      // Join an in-flight delete; under a final snapshot only if it takes cdkd's, and never resend
      // without the snapshot.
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
            noun: 'RDS DBCluster',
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
      this.logger.debug(safeMsg`DBCluster ${logicalId} is already deleting; waiting for it`);
    }
    if (!joinedInFlight) flip.deleteAccepted = true;
    // Do not log the snapshot identifier: it embeds the physical id, which may be secret-derived.
    if (finalSnapshotId) {
      this.logger.info(
        `Deleting DBCluster ${logicalId} with a final snapshot (DeletionPolicy: Snapshot)`
      );
    }

    this.logger.debug(`Successfully initiated deletion of DBCluster ${logicalId}`);

    await this.waitForClusterDeleted(
      logicalId,
      physicalId,
      sdkWaitCapMs('AWS::RDS::DBCluster', RDS_DELETE_WAIT_MS)
    ).catch(rethrowDeleteStarted);
    flip.deleteAccepted = true;
  } catch (error) {
    if (error instanceof RecordedIdentityError) {
      if (detachedFrom !== undefined)
        this.logger.warn(detachedBeforeRefusal('RDS DB cluster', logicalId));
      // Do not re-enable protection here: it goes by name, and the cluster under that name is not
      // proven ours.
      if (flip.flippedOffByThisRun && !flip.deleteAccepted) {
        flip.flippedOffByThisRun = false;
        this.logger.warn(
          safeMsg`RDS DB cluster ${logicalId}: this delete turned its deletion protection off, ` +
            `and cdkd did not turn it back on because it cannot confirm the RDS DB cluster now under the ` +
            `name is the one it recorded; check the deletion protection of the one you keep.`
        );
      }
      throw error;
    }
    if (error instanceof ExpressWriterRefusal) {
      const refusal = markNotGone(
        markNonRetryable(
          new ProvisioningError(
            `Failed to delete DBCluster ${logicalId}: ${maskerOrIdentity(context?.maskSecrets)(error.message)}`,
            resourceType,
            logicalId,
            physicalId,
            error
          )
        )
      );
      throw progress.stripped ? markDeleteStarted(refusal) : refusal;
    }
    if (error instanceof GlobalClusterDetachError) {
      // markNotGone: an AWS "not found" in the detail must not read as the cluster being gone.
      const detachFailure = markNotGone(
        markNonRetryable(
          new ProvisioningError(
            `Failed to delete DBCluster ${logicalId}: ${error.message}`,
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
          safeMsg`  RDS DB cluster ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
        );
      } else {
        this.logger.debug(`DBCluster ${logicalId} does not exist, skipping deletion`);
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
          `Failed to delete DBCluster ${logicalId}: ${text}${detachedNote}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    throw progress.stripped ? markDeleteStarted(failure) : failure;
  }
}

export async function partialClusterRetiring(
  this: RDSProvider,
  dbClusterIdentifier: string
): Promise<'gone' | 'deleting' | undefined> {
  try {
    const cluster = await this.describeDBCluster(dbClusterIdentifier);
    return cluster?.Status === 'deleting' ? 'deleting' : undefined;
  } catch (error) {
    return error instanceof Error && error.name === 'DBClusterNotFoundFault' ? 'gone' : undefined;
  }
}

export function wrapGlobalClusterDetachError(
  this: RDSProvider,
  error: unknown,
  mask: (text: string) => string,
  build: (text: string) => string
): GlobalClusterDetachError {
  const failure = describeAwsFailure(error);
  if (failure.redacted) this.logger.debug(mask(build(mask(failure.detail))));
  return new GlobalClusterDetachError(build(mask(failure.summary)));
}

/**
 * Detach is irreversible, so on delete refuse a protected cluster first; an update's detach
 * ignores protection.
 */
export async function detachFromGlobalCluster(
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  globalClusterId: string,
  { beforeDelete, removeProtection, confirm }: GlobalClusterDetachOptions,
  progress: DeleteProgress,
  mask: (text: string) => string
): Promise<boolean> {
  const reads = waitReads(this.logger, `DBCluster ${logicalId}`, 'ends-on-interrupt', mask);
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
  const detachWaitMs = withinEnclosingDeadlineMs(
    sdkWaitCapMs('AWS::RDS::DBCluster', RDS_DELETE_WAIT_MS)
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

  // AWS refuses to detach a primary with secondaries as a busy fault no wait clears, so fail at
  // once.
  for (;;) {
    unanswered = undefined;
    let members:
      | Array<{ DBClusterArn?: string | undefined; IsWriter?: boolean | undefined }>
      | undefined;
    try {
      const response = await this.getClient().send(
        new DescribeGlobalClustersCommand({ GlobalClusterIdentifier: globalClusterId })
      );
      members = response.GlobalClusters?.[0]?.GlobalClusterMembers ?? [];
    } catch (error) {
      const name = awsErrorName(error);
      if (name === 'GlobalClusterNotFoundFault') {
        members = [];
      } else if (TRANSIENT_DETACH_FAULTS.has(name) || isTransientReadFailure(error)) {
        endWaitIfInterrupted(`Global cluster detach of ${logicalId}`);
        unanswered = error;
      } else {
        throw this.wrapGlobalClusterDetachError(
          error,
          mask,
          (text) =>
            safeMsg`could not read the members of global cluster ${globalClusterId} to detach ${physicalId} (${text})`
        );
      }
    }
    if (members === undefined) {
      await backOff();
      continue;
    }
    const own = members.find((member) => member.DBClusterArn === clusterArn);
    // RDS refuses to detach a non-member; a `modifying` cluster must settle before delete or
    // modify.
    if (own === undefined) {
      for (let status = cluster.Status; status === 'modifying';) {
        await backOff();
        const read = await reads.answer(() => this.describeDBCluster(physicalId));
        if (read) status = read.value?.Status;
      }
      return false;
    }
    // Use identifiers, not ARNs: an ARN carries the account id.
    const others = members
      .filter((member) => member.DBClusterArn !== clusterArn)
      .map(
        (member) =>
          /^arn:[^:]*:rds:[^:]*:[^:]*:cluster:(.+)$/.exec(member.DBClusterArn ?? '')?.[1] ??
          '(unnamed)'
      );
    if (own.IsWriter === true && others.length > 0) {
      throw new GlobalClusterDetachError(
        mask(
          safeMsg`${physicalId} is the primary of global cluster ${globalClusterId}, which still has other members (${others.join(', ')}); detach or delete them first, then re-run`
        )
      );
    }
    break;
  }

  unanswered = undefined;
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
        mask(
          beforeDelete
            ? safeMsg`Detaching DBCluster ${logicalId} from global cluster ${globalClusterId} before the delete`
            : safeMsg`Detaching DBCluster ${logicalId} from global cluster ${globalClusterId}: GlobalClusterIdentifier was removed`
        )
      );
      break;
    } catch (error) {
      const name = awsErrorName(error);
      if (name === 'GlobalClusterNotFoundFault') return false;
      if (name === 'DBClusterNotFoundFault') break;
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
    unanswered = undefined;
    let stillMember: boolean | undefined;
    try {
      const response = await this.getClient().send(
        new DescribeGlobalClustersCommand({ GlobalClusterIdentifier: globalClusterId })
      );
      stillMember = (response.GlobalClusters?.[0]?.GlobalClusterMembers ?? []).some(
        (member) => member.DBClusterArn === clusterArn
      );
    } catch (error) {
      const name = awsErrorName(error);
      if (name === 'GlobalClusterNotFoundFault') {
        stillMember = false;
      } else if (TRANSIENT_DETACH_FAULTS.has(name) || isTransientReadFailure(error)) {
        endWaitIfInterrupted(`Global cluster detach of ${logicalId}`);
        unanswered = error;
      } else {
        throw this.wrapGlobalClusterDetachError(
          error,
          mask,
          (text) =>
            safeMsg`could not confirm ${physicalId} left global cluster ${globalClusterId} (${text})`
        );
      }
    }
    if (stillMember === false) {
      const read = await reads.answer(() => this.describeDBCluster(physicalId));
      const after = read?.value;
      if (read && after === undefined) return true;
      this.logger.debug(safeMsg`DBCluster ${physicalId} status after the detach: ${after?.Status}`);
      if (after?.Status === 'available') return true;
    }
    await backOff();
  }
}

export async function deleteAfterProtectionFlip(
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  send: () => Promise<unknown>
): Promise<void> {
  await deleteAfterProtectionFlipWithFinalSnapshot({
    stateFault: 'InvalidDBClusterStateFault',
    send,
    noun: 'cluster',
    label: 'DBCluster',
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

export async function readRecordedClusterIdentity(
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context: DeleteContext | undefined
): Promise<DBCluster | undefined> {
  if (recordedIdentityId(resourceType, context) === undefined) return undefined;
  const read = async (): Promise<DBCluster | undefined> => {
    let cluster: DBCluster | undefined;
    try {
      cluster = await this.describeDBCluster(physicalId);
    } catch (error) {
      throw (
        deniedIdentityReadRefusal(error, {
          label: 'RDS DB cluster',
          permission: 'rds:DescribeDBClusters',
          resourceType,
          logicalId,
          physicalId,
          context,
        }) ?? error
      );
    }
    return cluster?.DBClusterIdentifier?.toLowerCase() === physicalId.toLowerCase()
      ? cluster
      : undefined;
  };
  let latest = await read();
  await assertRecordedIdentity({
    label: 'RDS DB cluster',
    replacedBy:
      'an RDS blue/green switchover, or a restore from a snapshot or to a point in time under the same identifier',
    resourceType,
    logicalId,
    physicalId,
    liveId: latest?.DbClusterResourceId,
    reread: async () => {
      latest = await read();
      return latest?.DbClusterResourceId;
    },
    context,
  });
  return latest;
}
