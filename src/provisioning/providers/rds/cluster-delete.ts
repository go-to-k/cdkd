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

/**
 * The compensation boundary (issue #2204): a `--remove-protection` flip whose
 * delete then fails terminally is undone here, so a destroy that did not
 * happen does not leave a live cluster with its guard stripped.
 */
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
      // go-to-k/cdkd#5639: the flip succeeds in the window a busy cluster
      // opens, so the re-enable waits that window out too, within the same
      // bounded budget, rather than leaving the guard off on one refusal.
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
  // Issue #4029: set once a global-cluster detach was issued, so a delete
  // failing after it says the cluster is already standalone.
  let detachedFrom: string | undefined;
  // go-to-k/cdkd#4946: set once the detach is accepted, even when its wait
  // then fails: a detached cluster is not the global member its record
  // describes, so a refused delete is never read as a whole survivor.
  const progress: DeleteProgress = { stripped: false };

  try {
    // go-to-k/cdkd#6655 (D1): with a `DBClusterResourceId` recorded, the
    // cluster under the identifier must be the one cdkd created, checked
    // before the protection flip, the global-cluster detach, the express
    // writer's delete or the cluster delete. Its describe is reused below.
    const identityRead = await readRecordedClusterIdentity.call(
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
            (identityRead ?? (await this.describeDBCluster(physicalId)))?.DeletionProtection ===
            true,
          // go-to-k/cdkd#5639: RDS refuses the flip while the cluster is
          // busy (a member still taking its settings); wait that out and
          // resend, within a bounded budget.
          disable: async () => {
            await modifyDbInstanceWhenAvailable({
              send: () =>
                this.getClient().send(
                  new ModifyDBClusterCommand({
                    DBClusterIdentifier: physicalId,
                    DeletionProtection: false,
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
              remainingMs: enclosingDeadlineRemainingMs(),
              maxWaitMs: PROTECTION_FLIP_RETRY_WAIT_MS,
              command: 'destroy',
            });
          },
        });
        this.logger.debug(`Disabled DeletionProtection on DBCluster ${logicalId} before delete`);
      } catch (disableError) {
        if (!this.isNotFoundError(disableError, 'DBClusterNotFoundFault')) {
          this.logger.debug(
            maskerOrIdentity(context?.maskSecrets)(
              `Could not disable deletion protection for DBCluster ${logicalId}: ${describeAwsFailure(disableError).detail}`
            )
          );
        }
      }
    }

    // Issue #4029: a global-cluster member cannot be deleted until it is
    // detached, which is what the Cloud Control handler did before its own
    // (unwanted) final snapshot.
    // go-to-k/cdkd#5639: a restore (point in time or snapshot) joins none (no restore call
    // has no member for it), so a restored record's one is detached only when
    // AWS lists the cluster as its member.
    // go-to-k/cdkd#6104: a source key the record lists as an accepted drop
    // was never sent, so its create was plain; no list reads as before.
    const acceptedDrops = recordedCreateOnlyDropsOf(context);
    const restored = isRestoredRecord(properties, acceptedDrops);
    const globalClusterId = recordedGlobalClusterIdentifier(properties);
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
        { beforeDelete: true, removeProtection: context?.removeProtection === true },
        progress,
        maskerOrIdentity(context?.maskSecrets)
      ))
        ? globalClusterId
        : undefined;
    }

    // go-to-k/cdkd#5984: RDS refuses the cluster delete while the writer it
    // created for an express-configuration cluster exists.
    // go-to-k/cdkd#5639: a restore (point in time or snapshot) creates no writer, and its
    // record holds no writer id; a restored record is then never handed a
    // writer by name. One that holds an id (a plain create recorded with its
    // source under `--prefer-sdk-route`) made a writer: delete it, matched by
    // that id and by the live cluster listing it, as for any other record.
    // go-to-k/cdkd#6104: a `WithExpressConfiguration` the record lists as an
    // accepted drop was never sent, so RDS made no writer: an instance under
    // the writer's name is not one cdkd created, and is never deleted here.
    const recordedWriterId = recordedExpressWriterId(context?.recordedAttributes);
    if (
      !(restored && recordedWriterId === undefined) &&
      !acceptedDrops.has('WithExpressConfiguration') &&
      expressConfigurationFlag(properties?.['WithExpressConfiguration']) === true
    ) {
      const writerDeleted = await deleteExpressWriter.call(
        this,
        logicalId,
        physicalId,
        // The identity describe, when one was made: the flip in between is
        // what `flippedOffByThisRun` covers, and the detach changes no member.
        identityRead ?? (await this.describeDBCluster(physicalId)),
        recordedWriterId,
        // The read can lag the flip this run just made.
        flip.flippedOffByThisRun,
        maskerOrIdentity(context?.maskSecrets)
      );
      if (writerDeleted) progress.stripped = true;
    }

    // `DeletionPolicy: Snapshot` (issue #1352): flip to the atomic
    // final-snapshot delete when the destroy call site passed an id.
    const finalSnapshotId = context?.finalSnapshotIdentifier;
    // Issue #5155: a final snapshot needs `available`, which the flip above
    // briefly takes away. Only a flip of this run AND a snapshot wait, and
    // never once AWS accepted the delete (a re-entry after a failed wait).
    const sendDelete = () =>
      this.getClient().send(
        new DeleteDBClusterCommand({
          DBClusterIdentifier: physicalId,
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
        await this.deleteAfterProtectionFlip(logicalId, physicalId, sendDelete);
      } else {
        await sendDelete();
      }
    } catch (deleteError) {
      // go-to-k/cdkd#7933: a delete already under way (an earlier attempt
      // whose wait failed) is waited on, not failed; under a final snapshot
      // only when it is taking cdkd's snapshot of this cluster. Never resent
      // without the snapshot: AWS accepts that while one runs.
      if (
        !(await joinsInFlightDelete(
          deleteError,
          finalSnapshotId,
          rdsFamilyClusterInFlightSite({
            physicalId,
            resourceType,
            describe: () => this.describeDBCluster(physicalId),
            isNotFound: (error) => this.isNotFoundError(error, 'DBClusterNotFoundFault'),
            describeSnapshots: (marker) =>
              this.getClient().send(
                new DescribeDBClusterSnapshotsCommand({
                  DBClusterIdentifier: physicalId,
                  ...(marker !== undefined ? { Marker: marker } : {}),
                })
              ),
            sleep: (ms) => this.sleep(ms),
          })
        ))
      ) {
        throw deleteError;
      }
      joinedInFlight = true;
      this.logger.debug(safeMsg`DBCluster ${logicalId} is already deleting; waiting for it`);
    }
    // AWS took the delete: a later throw is the WAIT failing, and the guard
    // must not be put back on a cluster that is being deleted.
    if (!joinedInFlight) flip.deleteAccepted = true;
    // Not the identifier: it embeds the physical id, which may be secret-derived
    // (#4111). It is `<sanitized physical id>-final-<UTC timestamp>` (docs/cli-destroy.md).
    if (finalSnapshotId) {
      this.logger.info(
        `Deleting DBCluster ${logicalId} with a final snapshot (DeletionPolicy: Snapshot)`
      );
    }

    this.logger.debug(`Successfully initiated deletion of DBCluster ${logicalId}`);

    // Wait for cluster to be fully deleted
    await this.waitForClusterDeleted(
      logicalId,
      physicalId,
      // go-to-k/cdkd#8731: an explicit larger --resource-timeout raises it.
      sdkWaitCapMs('AWS::RDS::DBCluster', RDS_DELETE_WAIT_MS)
    );
    flip.deleteAccepted = true;
  } catch (error) {
    // go-to-k/cdkd#6655: the identity refusals, already worded (no AWS text)
    // and marked; raised before any write, so never `markDeleteStarted`.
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
          safeMsg`RDS DB cluster ${logicalId}: an earlier attempt of this delete turned its deletion protection off, ` +
            `and cdkd did not turn it back on because it cannot confirm the RDS DB cluster now under the ` +
            `name is the one it recorded; check the deletion protection of the one you keep.`
        );
      }
      throw error;
    }
    if (error instanceof ExpressWriterRefusal) {
      // Raised before the writer or cluster delete. Not gone (#5228), and
      // non-retryable: a retry reads the same members.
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
      // Not gone, so the destroy / deploy classifiers never read an AWS
      // "not found" in the detail as the cluster being gone (#5228). Also
      // non-retryable: the detach already waited out busy states and
      // throttles within the delete budget, so a retry would only spend it
      // again; a re-run of the destroy repeats the detach.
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
    if (this.isNotFoundError(error, 'DBClusterNotFoundFault')) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      if (context?.failedCreateOrphan === true) {
        // go-to-k/cdkd#4606: a journaled orphan already gone settles with
        // exit 0, so say so once. Masked by the caller's printing bag.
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

/**
 * Issue #5426: after a failed cleanup delete of a partially-created cluster,
 * whether AWS already has it on its way out: `gone` on `DBClusterNotFoundFault`
 * by class, `deleting` on that status, `undefined` for anything else (an
 * empty read or another failure included), which keeps the caller's warning.
 */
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

/**
 * A {@link GlobalClusterDetachError} for a failed detach or membership read.
 * Its message is the "Failed to delete DBCluster" wrap's, which is persisted
 * to `deployments/{runId}.jsonl`, so an AWS-authored failure is named by its
 * CLASS plus the `--verbose` pointer (go-to-k/cdkd#2319) and AWS's text goes
 * to `debug` through the delete's masker. No `cause` is threaded, as before
 * (the wrap is non-retryable, so no retry classifier needs AWS's text on a
 * chain).
 */
export function wrapGlobalClusterDetachError(
  this: RDSProvider,
  error: unknown,
  mask: (text: string) => string,
  build: (text: string) => string
): GlobalClusterDetachError {
  const failure = describeAwsFailure(error);
  if (failure.redacted) this.logger.debug(mask(build(mask(failure.detail))));
  // Masked: the class is AWS-authored text too.
  return new GlobalClusterDetachError(build(mask(failure.summary)));
}

/**
 * Detach cluster `physicalId` from global cluster `globalClusterId` and wait
 * until it is out of the member list and `available` again, as the
 * CloudFormation handler does before its delete (issue #4029). Returns
 * whether a detach was issued, for the caller's failure message.
 *
 * The PRIMARY of a global cluster that still has other members is refused
 * at once, naming them (go-to-k/cdkd#5853): AWS refuses its detach, as a
 * busy fault no wait clears.
 *
 * The detach is IRREVERSIBLE (a secondary becomes a standalone writer), so
 * `beforeDelete`, a cluster whose deletion protection is still on is refused
 * BEFORE it: the delete could only fail after it. Under `--remove-protection`
 * the flip just made gets a short grace to show. An update's detach (a
 * removed `GlobalClusterIdentifier`, go-to-k/cdkd#5639) is the change
 * itself, and deletion protection guards only a delete, so it is not
 * consulted there.
 *
 * A cluster that is gone surfaces as the describe's `DBClusterNotFoundFault`
 * or an empty answer, both left to the caller's region-checked not-found
 * arm. A global cluster that is gone, or a cluster that is not (or no
 * longer) a member, needs no detach. A busy cluster or global cluster, or a
 * throttle, is waited through within the delete budget. Every other failure
 * is a {@link GlobalClusterDetachError}.
 */
export async function detachFromGlobalCluster(
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  globalClusterId: string,
  { beforeDelete, removeProtection }: { beforeDelete: boolean; removeProtection: boolean },
  progress: DeleteProgress,
  mask: (text: string) => string
): Promise<boolean> {
  let cluster = await this.describeDBCluster(physicalId);
  for (let i = 0; removeProtection && cluster?.DeletionProtection === true && i < 6; i++) {
    await this.sleep(5_000);
    cluster = await this.describeDBCluster(physicalId);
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
  // The protection flip may be down: the detach fails, and the flip is put
  // back, inside the deadline even with no flag (go-to-k/cdkd#8731 review).
  const detachWaitMs = withinEnclosingDeadlineMs(
    sdkWaitCapMs('AWS::RDS::DBCluster', RDS_DELETE_WAIT_MS)
  );
  let delay = 5_000;
  const backOff = async (): Promise<void> => {
    if (Date.now() - startTime >= detachWaitMs) {
      throw new GlobalClusterDetachError(
        safeMsg`timed out waiting for ${physicalId} to leave global cluster ${globalClusterId}`
      );
    }
    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  };

  // go-to-k/cdkd#5853: AWS refuses to detach the primary while secondaries
  // remain, as `InvalidGlobalClusterStateFault`, which the loop below waits
  // through as busy. No wait changes that, so name them and fail at once, as
  // the DocDB detach does. A busy or throttled read is waited through; a
  // global cluster that is gone has no members to check.
  for (;;) {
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
      } else if (!TRANSIENT_DETACH_FAULTS.has(name)) {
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
    // go-to-k/cdkd#8719: a cluster the global cluster does not hold (detached
    // outside cdkd, or by an update that failed after its detach) needs no
    // detach. RDS refuses one as InvalidParameterValue, and the record's
    // GlobalClusterIdentifier alone would fail every destroy. As DocDB does.
    // A detach an interrupted run sent leaves the cluster `modifying`, which
    // RDS refuses to delete or modify meanwhile: that settles first.
    if (own === undefined) {
      for (let status = cluster.Status; status === 'modifying';) {
        await backOff();
        status = (await this.describeDBCluster(physicalId))?.Status;
      }
      return false;
    }
    // The identifier, not the ARN: the ARN carries the account id.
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

  for (;;) {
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
      // Not (or no longer) a member: nothing to detach, and the delete that
      // follows reports the cluster's real state.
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
      } else if (!TRANSIENT_DETACH_FAULTS.has(name)) {
        throw this.wrapGlobalClusterDetachError(
          error,
          mask,
          (text) =>
            safeMsg`could not confirm ${physicalId} left global cluster ${globalClusterId} (${text})`
        );
      }
    }
    if (stillMember === false) {
      const after = await this.describeDBCluster(physicalId);
      if (after === undefined) return true;
      this.logger.debug(safeMsg`DBCluster ${physicalId} status after the detach: ${after.Status}`);
      if (after.Status === 'available') return true;
    }
    await backOff();
  }
}

/**
 * Issues #5155 / #5184: the final-snapshot delete after a `--remove-protection`
 * flip (deleteAfterProtectionFlipWithFinalSnapshot owns the wait, the retry
 * and their bounds).
 */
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

/**
 * go-to-k/cdkd#6655 (D1): a DB cluster delete addresses the cluster BY
 * IDENTIFIER, and an identifier freed by a delete can be taken again by
 * another cluster. With a `DBClusterResourceId` recorded, one
 * `DescribeDBClusters` must answer with it, or the delete is refused
 * (`RecordedIdentityMismatchError`) before any write: no protection flip, no
 * global-cluster detach, no writer or cluster delete, no final snapshot.
 * Returns that describe (the latest, after a mismatch's re-read) for the
 * delete's own reads to reuse.
 *
 * No usable `DBClusterResourceId` recorded (a legacy, masked or
 * secret-reference value): `undefined` with NO read, the by-identifier delete
 * as before. The not-found fault propagates to the delete's idempotent
 * not-found path; a denied read is the non-retryable
 * `deniedIdentityReadRefusal`; any other failure to the retry classifiers. A
 * response with no cluster of this identifier carries no id, and refuses
 * (`assertRecordedIdentity`).
 */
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
      // go-to-k/cdkd#6655: a denied read refuses, non-retryably, naming the
      // permission; every other failure keeps its path.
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
