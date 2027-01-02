import { sharedSaves } from './rollback-executor/shared-saves.js';
import {
  carriedCopyAt,
  recreatedCopyAt,
  takeLinkSkips,
} from './rollback-executor/recreated-copy-vouch.js';
import {
  isSegmentSupersededBySuccess,
  supersededJournalSegmentsOf,
} from '../types/state/superseded-journal-segments.js';
import {
  olderSegmentRestores,
  segmentsBefore,
} from './rollback-executor/replay-moved-id-readopt.js';
import type { RestoredRecords } from '../types/rollback-journal.js';
import { recreatedCopiesSaver, type RevisionMoves } from './rollback-executor/revision-readers.js';
import { journalKept, withLeftLiveReads } from './rollback-executor/left-live-reads.js';
import { newerJournalIds } from '../state/newer-ids.js';

export { newerJournalIds } from '../state/newer-ids.js';
import { restoredByReplay } from './rollback-executor/restored-records.js';
import {
  copiesBeside,
  newerReaderHit,
  newerReaderRefusal,
} from './rollback-executor/newer-readers-preflight.js';
import { holdStartedRotations } from './rollback-executor/started-credential-readers.js';
import { RollbackKeyHolds } from './pending-key-holds.js';
import { resolvedChildStackName, resolvedParentStackNameOf } from '../state/nested-stack-name.js';
import { createConcurrencyLimiter, type ConcurrencyLimiter } from '../utils/concurrency-limiter.js';
/**
 * A child's journal segments match the parent's by runId, not position: a self-rolled-back child
 * leaves segments the parent never reverts.
 */
import {
  recordStackAccessKeys,
  withStackAccessKeys,
  withReplaySegmentStart,
} from './stack-access-keys.js';
import { OtherStackMembers } from './other-stack-members.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import { withPrintingSecrets } from './resource-secrets-scope.js';
import {
  completedReplayEntries,
  journaledOrphanPrintingBag,
  maskEventTextWithBoundBags,
  stackSecretNamesMasker,
} from './secret-name-needles.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { S3StateBackend } from '../state/s3-state-backend.js';
import type { LockManager } from '../state/lock-manager.js';
import type { Logger } from '../types/config.js';
import {
  recordsToReplay,
  supersededAfterRollback,
  supersededResourcesOf,
  withoutSuperseded,
} from './superseded-resources.js';
import { withoutUnheldVersions } from './same-content-versions.js';
import {
  noteSavedReads,
  segmentCleanupOptions,
} from './rollback-executor/replay-moved-id-cleanup.js';
import { journaledCopiesOf } from './rollback-executor/attempt-reads.js';
import { splitImportedOps, type RollbackJournalSegment } from '../types/rollback-journal.js';
import {
  STATE_SCHEMA_VERSION_CURRENT,
  importableOutputs,
  orphansAfterRollback,
  stackInstanceIdCarriedFrom,
  type ResourceState,
  type StackOrphanRecord,
  type StackState,
  type SupersededResourceRecord,
} from '../types/state.js';
import {
  refuseMalformedOrphanRecords,
  refuseMalformedOrphans,
  refuseMalformedState,
} from '../state/malformed-resources-bag.js';
import {
  replayFailedOperations,
  replayRollback,
  type RollbackExecutorContext,
} from './rollback-executor.js';
import { noteSegmentCarry } from './rollback-executor/segment-carry.js';
import { makeForeignHolderScan } from './rollback-executor/journaled-orphans.js';
import { snapshotSegmentSurvivors } from './rollback-executor/replaced-survivor.js';
import { RollbackInlinePolicyWriters } from './inline-policy-claims.js';
import { producerRegionsFromState } from './secret-region-classification.js';
import { inheritProducerRegions, type ProducerRegionEvidence } from './producer-regions-scope.js';
import { markNonRetryable } from './retryable-errors.js';
import {
  withNestedStackContext,
  type NestedStackProviderContext,
} from '../provisioning/nested-stack-context.js';
import {
  getCurrentSkipPrefix,
  withSkipPrefix,
  withStackScope,
} from '../provisioning/resource-name.js';
import { stackInstanceIdOf } from '../state/stack-instance-id.js';
import {
  nameScopeOf,
  retiredAfterRollback,
  type RolledBackCreate,
} from '../state/name-generation.js';
import { displayIdent, displaySafe, displayStackName, safeMsg } from '../utils/display-safe.js';
import { withRecordedDependencies } from './deploy-engine/record-shape.js';
import { childStateSaver } from './nested-child-state-saver.js';
import { trackNestedRevert } from './rollback-executor/invalid-refusals.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import {
  letGoTakenBackCreates,
  sdkProviders,
  TrackedCopies,
  noteRecordedCreates,
} from '../provisioning/create-token-holders.js';
import {
  ledgerForStack,
  withCreateTokenLedger,
} from '../provisioning/providers/create-token-ledger.js';
import {
  childFailedOpLeftWarning,
  childJournalStamps,
  dropHandledChildFailedOps,
  nestedChildFailedOps,
  rolledBackOnItsOwnHint,
} from './nested-child-failed-ops.js';
import {
  nestedStackTagsMoved,
  restoreConditionVerdicts,
  restoreNestedStackTags,
} from './nested-pending-snapshot.js';
import { displacedKeyRecorder, keptAccessKeyWriter } from './retained-readoption.js';
import { retainedCopiesKeeper } from './rollback-executor/retained-copies.js';
import { refuseKeyJournalParseFailure } from './unsettled-key-holds.js';
import {
  replayDeleteMarks,
  revertGate,
  settlingAfterOp,
} from './rollback-executor/replay-delete-marks.js';
import { getNestedCleanupQueue } from './nested-cleanup-scope.js';
import { RevertWriteMarks } from './rollback-executor/revert-write-marks.js';

export const NESTED_PENDING_PARENT_REASON = 'nested-pending-parent' as const;

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

const MAX_NESTED_WALK_DEPTH = 32;

export function nestedChildStackName(parentStackName: string, logicalId: string): string {
  return `${parentStackName}~${logicalId}`;
}

export {
  displacedOpClause,
  displacedPhysicalIdShown,
  recordDisplacedSkips,
  type DisplacedOp,
} from './nested-child-displaced.js';
import { displacedOpClause, recordDisplacedSkips } from './nested-child-displaced.js';

export function revertedNestedRowIds(
  ops: ReadonlyArray<{ logicalId: string; resourceType: string; changeType: string }>
): string[] {
  return ops
    .filter((op) => op.resourceType === NESTED_STACK_TYPE && op.changeType === 'UPDATE')
    .map((op) => op.logicalId);
}

export type SettledNestedRows = Map<string, SettledNestedRows>;

export interface NestedRevertRun {
  readonly runId: string | undefined;
  readonly settled: SettledNestedRows;
  /** Whether every stack above has a journal that can replay the row again. */
  readonly journaled: boolean;
  warnings: number;
  /** Each child stack's moves and re-create evidence, shared across every parent segment (#9435). */
  readonly childMoves?: Map<string, RevisionMoves>;
}

const revertRunStorage = new AsyncLocalStorage<NestedRevertRun>();

/** A parent segment's run id, with the child moves the parent run's segments share. */
export interface NestedRunOf {
  readonly runId: string | undefined;
  readonly childMoves: Map<string, RevisionMoves>;
}

export function withNestedRevertRun<T>(
  of: string | undefined | NestedRunOf,
  fn: (run: NestedRevertRun) => T,
  journaled = true
): T {
  const outer = revertRunStorage.getStore();
  const { runId, childMoves } =
    typeof of === 'object' ? of : { runId: of, childMoves: new Map<string, RevisionMoves>() };
  const run: NestedRevertRun = {
    runId,
    settled: new Map(),
    journaled: journaled && (outer?.journaled ?? true),
    warnings: 0,
    childMoves: outer?.childMoves ?? childMoves,
  };
  return revertRunStorage.run(run, () => fn(run));
}

export function getNestedRevertRun(): NestedRevertRun | undefined {
  return revertRunStorage.getStore();
}

function errorText(error: unknown): string {
  return displaySafe(describeAwsFailure(error).detail);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const NESTED_JOURNAL_SWEEP_CONCURRENCY = 10;

/**
 * Delete without loading first, so an unparseable journal is removed too. Never throws; each
 * delete takes the child's lock. A nested stack never holds a slot while it waits for the ones
 * below it, or a deep tree would deadlock. `beforeDelete` runs for several nested stacks at once.
 */
export async function dropNestedChildJournals(args: {
  stateBackend: S3StateBackend;
  lockManager: JournalLock;
  parentStackName: string;
  region: string;
  resources: Record<string, ResourceState> | undefined;
  logger: Pick<Logger, 'debug' | 'warn'>;
  beforeDelete?: (child: string, state: StackState | undefined, etag?: string) => Promise<boolean>;
  onDeleteFailed?: (child: string) => Promise<void>;
  depth?: number;
  limiter?: ConcurrencyLimiter;
}): Promise<void> {
  const { stateBackend, parentStackName, region, resources, logger } = args;
  const depth = args.depth ?? 0;
  const limiter = args.limiter ?? createConcurrencyLimiter(NESTED_JOURNAL_SWEEP_CONCURRENCY);
  if (!isPlainRecord(resources)) return;
  if (depthExceeded(depth, parentStackName, logger)) return;
  const dropChild = async (logicalId: string): Promise<void> => {
    const child = nestedChildStackName(parentStackName, logicalId);
    try {
      const data = await limiter.schedule(() => stateBackend.getState(child, region)).promise;
      if (
        data &&
        isPlainRecord(data.state) &&
        isPlainRecord(data.state.resources) &&
        (data.state.stackName === undefined || data.state.stackName === child)
      ) {
        await dropNestedChildJournals({
          ...args,
          parentStackName: child,
          resources: data.state.resources,
          depth: depth + 1,
          limiter,
        });
      }
    } catch (error) {
      warnUncleared(logger, child, error);
    }
    // Outside the state read's try: a child with unreadable state still has its journal deleted.
    try {
      const clear = async (): Promise<boolean> => {
        if (args.beforeDelete) {
          const own = await readOwnRecord(stateBackend, child, region);
          if (!(await args.beforeDelete(child, own?.state, own?.etag))) return false;
        }
        let gone: boolean | void;
        try {
          gone = await stateBackend.deleteRollbackJournal(child, region);
        } catch (error) {
          await args.onDeleteFailed?.(child);
          throw error;
        }
        if (gone === false) {
          await args.onDeleteFailed?.(child);
          return false;
        }
        return true;
      };
      const deleted = await limiter.schedule(() =>
        withChildLock(args.lockManager, child, region, logger, clear)
      ).promise;
      if (deleted) {
        logger.debug(safeMsg`Deleted the rollback journal of nested stack ${displaySafe(child)}`);
      }
    } catch (error) {
      warnUncleared(logger, child, error);
    }
  };
  await Promise.all(
    Object.entries(resources)
      .filter(([, record]) => isPlainRecord(record) && record['resourceType'] === NESTED_STACK_TYPE)
      .map(([logicalId]) => dropChild(logicalId))
  );
}

export async function recordChildTemplateDependencies(args: {
  stateBackend: Pick<S3StateBackend, 'saveState'>;
  child: string;
  region: string;
  state: StackState;
  etag: string;
  segments: readonly RollbackJournalSegment[];
  runId: string | undefined;
  logger: Pick<Logger, 'debug' | 'warn'>;
}): Promise<void> {
  const { child, state, runId, logger } = args;
  if (runId === undefined) return;
  const lists = args.segments.findLast(
    (segment) => segment.runId === runId && segment.reason === NESTED_PENDING_PARENT_REASON
  )?.templateDependencies;
  if (lists === undefined) return;
  const resources = withRecordedDependencies(state.resources, lists, () =>
    logger.debug(
      safeMsg`Kept the recorded dependencies of nested stack ${displaySafe(child)}: the template's would form a cycle.`
    )
  );
  if (resources === undefined) return;
  try {
    await args.stateBackend.saveState(
      child,
      args.region,
      {
        ...state,
        ...stackInstanceIdCarriedFrom(state),
        resources,
        lastModified: Date.now(),
      },
      { expectedEtag: args.etag }
    );
  } catch (error) {
    logger.warn(
      safeMsg`Could not record the template's dependencies on nested stack ${displaySafe(child)}: ` +
        safeMsg`${errorText(error)}. A destroy may order its resources by an older template.`
    );
  }
}

async function readOwnRecord(
  stateBackend: S3StateBackend,
  child: string,
  region: string
): Promise<{ state: StackState; etag: string | undefined } | undefined> {
  try {
    const data = await stateBackend.getState(child, region);
    if (
      data &&
      isPlainRecord(data.state) &&
      isPlainRecord(data.state.resources) &&
      (data.state.stackName === undefined || data.state.stackName === child)
    ) {
      return { state: data.state, etag: data.etag };
    }
  } catch {
    // Unreadable: the caller treats undefined as a record that may own anything.
  }
  return undefined;
}

/**
 * Drop only pending segments, and only once the rollback is settled (state saved, segment popped
 * or re-recorded).
 */
export async function dropSettledNestedJournals(args: {
  stateBackend: S3StateBackend;
  lockManager: JournalLock;
  parentStackName: string;
  region: string;
  settled: SettledNestedRows;
  runId: string | undefined;
  logger: Pick<Logger, 'debug' | 'warn'>;
  depth?: number;
  limiter?: ConcurrencyLimiter;
}): Promise<void> {
  const { stateBackend, parentStackName, region, runId, logger } = args;
  const depth = args.depth ?? 0;
  const limiter = args.limiter ?? createConcurrencyLimiter(NESTED_JOURNAL_SWEEP_CONCURRENCY);
  if (runId === undefined) return;
  if (depthExceeded(depth, parentStackName, logger)) return;
  const isSettled = (segment: RollbackJournalSegment): boolean =>
    segment.runId === runId && segment.reason === NESTED_PENDING_PARENT_REASON;
  const dropChild = async (logicalId: string, grandchildren: SettledNestedRows): Promise<void> => {
    const child = nestedChildStackName(parentStackName, logicalId);
    if (grandchildren.size > 0) {
      await dropSettledNestedJournals({
        ...args,
        parentStackName: child,
        settled: grandchildren,
        depth: depth + 1,
        limiter,
      });
    }
    try {
      const removed = await limiter.schedule(() =>
        withChildLock(args.lockManager, child, region, logger, () =>
          stateBackend.dropRollbackJournalSegments(child, region, isSettled)
        )
      ).promise;
      if (removed > 0) {
        logger.debug(
          safeMsg`Dropped ${removed} settled rollback journal segment(s) of ${displaySafe(child)}`
        );
      }
    } catch (error) {
      warnUncleared(logger, child, error);
    }
  };
  await Promise.all(
    [...args.settled].map(([logicalId, grandchildren]) => dropChild(logicalId, grandchildren))
  );
}

export type JournalLock = Pick<LockManager, 'acquireLockWithRetry' | 'releaseLock'>;

async function withChildLock<T>(
  lockManager: JournalLock,
  child: string,
  region: string,
  logger: Pick<Logger, 'warn'>,
  fn: () => Promise<T>
): Promise<T> {
  await lockManager.acquireLockWithRetry(child, region, undefined, 'rollback');
  try {
    return await fn();
  } finally {
    await lockManager.releaseLock(child, region).catch((error: unknown) => {
      logger.warn(
        safeMsg`Failed to release the lock of nested stack ${displayIdent(child)}: ${errorText(error)}`
      );
    });
  }
}

function depthExceeded(
  depth: number,
  parentStackName: string,
  logger: Pick<Logger, 'warn'>
): boolean {
  if (depth < MAX_NESTED_WALK_DEPTH) return false;
  logger.warn(
    safeMsg`Stopped clearing nested rollback journals below ${displayIdent(parentStackName)}: ` +
      safeMsg`the nesting is deeper than ${MAX_NESTED_WALK_DEPTH} levels.`
  );
  return true;
}

function warnUncleared(logger: Pick<Logger, 'warn'>, child: string, error: unknown): void {
  logger.warn(
    safeMsg`Could not clear the rollback journal of nested stack ${displayIdent(child)}: ${errorText(error)}. ` +
      `It is inert to every parent revert (they select segments by run) and the next ` +
      `successful deploy of the top-level stack removes it.`
  );
}

/**
 * Never restore by re-deploying a template: the current synth diffs NO_CHANGE over the failed
 * config. Throws rather than fake a restore.
 */
/** The child's revert strips only the child's own keys. */
export function revertNestedChildFromJournal(
  args: Parameters<typeof revertNestedChildScoped>[0]
): Promise<{ warnings: number }> {
  return withStackAccessKeys(
    false,
    () => revertNestedChildScoped(args),
    undefined,
    keptAccessKeyWriter(args.ctx.stateBackend, args.childStackName, args.region)
  );
}

async function revertNestedChildScoped(args: {
  ctx: NestedStackProviderContext;
  logicalId: string;
  childStackName: string;
  region: string;
  run: NestedRevertRun;
  logger: Logger;
  /** Absent reads as INCOMPLETE: the child then refuses every region-less secret reference. */
  inheritedProducerRegions?: ProducerRegionEvidence | undefined;
}): Promise<{ warnings: number }> {
  const { ctx, logicalId, childStackName, region, run, logger } = args;
  const runId = run.runId;
  const shownChild = displayIdent(childStackName);
  const refuse = (detail: string): never => {
    throw markNonRetryable(
      new Error(
        `Cannot revert nested stack ${shownChild} (row ${displayIdent(logicalId)}): ${detail} ` +
          `The child was NOT (fully) reverted and may still hold the failed deploy's configuration. ` +
          `Inspect it with ${proseQuoted(cdkdRemedy('cdkd state show'))}; re-run the rollback once the cause is fixed (its ` +
          `journal is kept), or re-deploy the parent to converge.`
      )
    );
  };

  // A runId-less segment matches every other runId-less one.
  if (runId === undefined) {
    refuse('the rollback carries no deploy run id to select its journal segments by.');
  }

  await ctx.lockManager.acquireLockWithRetry(childStackName, region, undefined, 'rollback');
  try {
    const stateData = await ctx.stateBackend.getState(childStackName, region);
    if (!stateData) refuse('its state.json is missing.');
    if (stateData!.divergentBodyRegion !== undefined) {
      refuse("its state record's region field disagrees with the key it is stored under.");
    }
    const base: StackState = stateData!.state;
    recordStackAccessKeys(base);
    const refusalRecovery = {
      profile: ctx.destroyOptions?.profile,
      stateBucket: ctx.stateBucket,
      statePrefix: ctx.destroyOptions?.statePrefix,
    };
    refuseMalformedState(base, childStackName, region, refusalRecovery);
    refuseMalformedOrphans(base, childStackName, region, refusalRecovery);
    refuseMalformedOrphanRecords(base, childStackName, region, refusalRecovery);
    const childNamingScope = nameScopeOf(
      childStackName,
      stackInstanceIdOf(base, displayStackName(childStackName)),
      base
    );

    const journal = await ctx.stateBackend
      .loadRollbackJournal(childStackName, region)
      .catch((error: unknown) => {
        refuseKeyJournalParseFailure(childStackName, error, base, 'the nested stack revert');
        throw error;
      });
    const segments = (journal?.segments ?? []).filter((segment) => segment.runId === runId);
    if (segments.length === 0) {
      refuse(
        'its rollback journal holds no segment for this deploy run, so there is no record of ' +
          'what it held before.' +
          (await rolledBackOnItsOwnHint({
            stateBackend: ctx.stateBackend,
            parentStackName: ctx.parentStackName,
            logicalId,
            childStackName,
            region,
            runId: runId!,
          }))
      );
    }

    const completedOps = segments.flatMap((segment) => segment.operations ?? []);
    const keyHolds = new RollbackKeyHolds(base, completedOps, true);
    const stateResources = recordsToReplay(base);
    getNestedCleanupQueue()?.tree.rewound.set(childStackName, () => Object.entries(stateResources));
    const mintedOrphans: StackOrphanRecord[] = [];
    const rolledBackCreates: RolledBackCreate[] = [];
    const supersededHost: { supersededResources?: SupersededResourceRecord[] } = {};
    recordStackAccessKeys({ resources: stateResources });
    recordStackAccessKeys(supersededHost);
    // The oldest segment that CARRIES a snapshot: segments[0] may be the child's own failure.
    const snapshot = segments.find((s) => s.previousOutputs);
    const restoredOutputs = snapshot?.previousOutputs;
    const restoredReads = segments.find((s) => s.previousCrossStackReads)?.previousCrossStackReads;
    // Stays false during the replay: restore outputs/reads only if no op failed, or consumers read
    // old exports over unreverted resources.
    let restoring = false;
    let revertedClean = false;
    let reverts: RevertWriteMarks | undefined;
    let marksStale = false;
    // The marker comes from `base` at each save: a copy taken here would write back a dropped one.
    const {
      skippedOutputs: _dropped,
      destroyUnsettled: _marker,
      ...carried
    } = withoutSuperseded(base);
    const next = (): StackState => ({
      ...carried,
      ...stackInstanceIdCarriedFrom(withoutSuperseded(base)),
      ...keyHolds.apply(
        supersededAfterRollback(base, supersededHost, stateResources),
        stateResources
      ),
      version: STATE_SCHEMA_VERSION_CURRENT,
      region,
      resources: { ...(reverts?.overlay(stateResources) ?? stateResources) },
      ...orphansAfterRollback(base, mintedOrphans),
      ...retiredAfterRollback(base, mintedOrphans, rolledBackCreates),
      ...(restoring && restoredOutputs && { outputs: { ...restoredOutputs.outputs } }),
      ...(restoring &&
        restoredReads && {
          ...(restoredReads.imports && { imports: [...restoredReads.imports] }),
          ...(restoredReads.outputReads && { outputReads: [...restoredReads.outputReads] }),
        }),
      ...(restoring &&
        restoredOutputs?.exportNames && { exportNames: [...restoredOutputs.exportNames] }),
      lastModified: Date.now(),
    });
    const nextState = (): StackState => {
      const state = next();
      restoreNestedStackTags(state, snapshot, base.nestedStackTags, revertedClean);
      restoreConditionVerdicts(state, snapshot, revertedClean);
      if (!restoring) return state;
      if (restoredOutputs && !restoredOutputs.exportNames) delete state.exportNames;
      if (restoredOutputs) delete state.outputReferenceProvenance;
      if (restoredReads && !restoredReads.imports) delete state.imports;
      if (restoredReads && !restoredReads.outputReads) delete state.outputReads;
      return state;
    };
    const saver = childStateSaver({
      stateBackend: ctx.stateBackend,
      childStackName,
      region,
      etag: stateData!.etag,
      nextState,
      shownChild,
      logicalId,
      logger,
    });
    const keepDisplacedKeys = displacedKeyRecorder(childStackName, logger);
    let displacedUnsaved = false;
    const evidence = withLeftLiveReads(
      recreatedCopiesSaver(ctx.stateBackend, childStackName, region, logger, saver),
      ctx.stateBackend,
      {
        stackName: childStackName,
        region,
        logger,
        host: supersededHost,
        stateResources,
        kept: journalKept(base, mintedOrphans, () => journal),
      },
      () => saver.declined(),
      () => (readsUnsaved = true)
    );
    let readsUnsaved = false;
    let linksUnsaved = false;
    const writeState = async (): Promise<void> => {
      displacedUnsaved = !(await keepDisplacedKeys(base, mintedOrphans));
      if (displacedUnsaved) return;
      readsUnsaved = false;
      // Unsaved re-create links: no state save, so a re-run never finds the record without them.
      if (!(await evidence.save())) {
        linksUnsaved = displacedUnsaved = true;
        return;
      }
      // The state save may drop the record that is the only other note of what was left live.
      if ((displacedUnsaved = readsUnsaved)) return;
      await saver.save();
    };
    // Steps run together: each waits for a save, which answers for itself whether it landed.
    const saveLanded = sharedSaves(async () => {
      await writeState();
      return !displacedUnsaved && saver.persisted();
    });
    const save = async (): Promise<void> => void (await saveLanded());

    const producerRegions = inheritProducerRegions(
      producerRegionsFromState({
        imports: [...(base.imports ?? []), ...(restoredReads?.imports ?? [])],
        outputReads: [...(base.outputReads ?? []), ...(restoredReads?.outputReads ?? [])],
      }),
      args.inheritedProducerRegions
    );
    const execCtx: RollbackExecutorContext = {
      providerRegistry: ctx.providerRegistry,
      supersededResources: supersededResourcesOf(base),
      ccCreateHistory: {
        state: base,
        segments: journal?.segments,
        mintedOrphans,
        supersededHost,
        retained: new Map(),
      },
      region,
      logger,
      ...(ctx.options?.eventRecorder && {
        recordEvent: (event) =>
          ctx.options!.eventRecorder!.record(maskEventTextWithBoundBags(event)),
      }),
      finalSnapshotClients: ctx.options?.finalSnapshotClients,
      skipFinalSnapshot:
        ctx.options?.skipFinalSnapshot === true || ctx.destroyOptions?.skipFinalSnapshot === true,
      // Only destroyOptions, never ctx.options: a deploy's automatic rollback keeps protection.
      ...(ctx.destroyOptions?.removeProtection === true && {
        removeProtection: true,
        foreignHolder: makeForeignHolderScan(ctx.stateBackend)({
          stackName: childStackName,
          region,
        }),
      }),
      importedProducerRegions: producerRegions.regions,
      producerRegionsIncomplete: !producerRegions.complete,
      nestedChildRevert: true,
      otherStacks: new OtherStackMembers({
        stateBackend: ctx.stateBackend,
        logger,
        stackName: childStackName,
        region,
        dropped: [base, supersededHost, { orphans: mintedOrphans }],
      }),
      maskStackSecretNames: stackSecretNamesMasker(stateResources, undefined),
    };
    const childCtx: NestedStackProviderContext = {
      ...ctx,
      parentStackName: childStackName,
      parentResolvedStackName: () => {
        const parentResolved = resolvedParentStackNameOf(ctx);
        return parentResolved === undefined
          ? undefined
          : resolvedChildStackName(parentResolved, logicalId, base, childStackName);
      },
      parentRegion: region,
      nestedTemplates: undefined,
    };

    execCtx.deleteMarks = replayDeleteMarks(
      base,
      async (onStart) => {
        onStart();
        if (!(await saveLanded())) throw new Error('the state was not saved');
      },
      childStackName
    );
    Object.assign(
      execCtx,
      revertGate(() => reverts, saveLanded, childStackName)
    );
    const saveAfterStep = settlingAfterOp(execCtx.deleteMarks, async (id) => {
      reverts?.done(id);
      await save();
    });
    const noteFailures = trackNestedRevert(childStackName, region);
    let failures = 0;
    let warnings = 0;
    const inlinePolicyWriters = new RollbackInlinePolicyWriters();
    const settledBelow: SettledNestedRows = new Map();
    const childLedger = ledgerForStack(ctx.stateBackend, childStackName, region);
    if (keyHolds.mustSaveAhead(stateResources)) {
      const notStarted =
        'it would keep an access key for resources that may still read it, and cdkd could not ' +
        'save that first, so no step ran.';
      if (!run.journaled) refuse(`no rollback journal of its parent was written. ${notStarted}`);
      await save();
      if (displacedUnsaved || !saver.persisted()) refuse(notStarted);
    }
    // A kill after a nested row's revert must not leave this run's tags recorded for it.
    if (nestedStackTagsMoved(snapshot, base.nestedStackTags, stateResources)) {
      await save();
      if (displacedUnsaved || !saver.persisted()) {
        refuse(
          'its record of the stack tags of its nested stacks could not be marked first, so no step ran.'
        );
      }
    }
    await noteRecordedCreates(
      childLedger,
      [
        ...Object.entries(stateResources).map(([logicalId, row]) => ({ ...row, logicalId })),
        ...segments.flatMap((segment) => segment.operations),
      ],
      sdkProviders(execCtx.providerRegistry)
    );
    saver.begin();
    await snapshotSegmentSurvivors(execCtx, segments);
    holdStartedRotations(completedOps, true);
    const failedOps = nestedChildFailedOps(segments, stateResources);
    // One run's moves and re-create evidence, shared newest-first as the stack's own replay does.
    const revisionMoves: RevisionMoves = run.childMoves?.get(childStackName) ?? new Map();
    const saved = (): boolean => saver.persisted() && !displacedUnsaved;
    const stamps = { backend: ctx.stateBackend, stackName: childStackName, region, logger, saved };
    const keepRetained = retainedCopiesKeeper(stamps, execCtx, () =>
      saved()
        ? { resources: stateResources, base, superseded: supersededHost, minted: mintedOrphans }
        : undefined
    );
    run.childMoves?.set(childStackName, revisionMoves);
    evidence.loadNewer(revisionMoves, journal?.segments ?? [], segments, stateResources);
    noteSavedReads(supersededHost, journal?.segments ?? []);
    const restoredNow = new Map<RollbackJournalSegment, RestoredRecords>();
    for (let s = segments.length - 1; s >= 0; s--) {
      const segment = segments[s]!;
      evidence.replaying(revisionMoves, segment);
      const older = segmentsBefore(journal?.segments ?? [], segment).filter(
        (kept) => !isSegmentSupersededBySuccess(supersededJournalSegmentsOf(base), kept)
      );
      execCtx.restoredByOlderSegment = (copy) => olderSegmentRestores(older, copy);
      const newerIds = newerJournalIds(journal?.segments ?? [], segment, stateResources, (newer) =>
        restoredNow.get(newer)
      );
      noteSegmentCarry(segment, stateResources);
      const skipPrefix = segment.skipPrefix ?? getCurrentSkipPrefix();
      const split = splitImportedOps(segment.operations, segment);
      const newerHit = newerReaderHit({
        operations: split.replay,
        failedOperations: failedOps.replay.get(segment) ?? [],
        stateResources,
        newerIds,
        orphanLogicalIds: new Set(),
        moves: revisionMoves,
        ...copiesBeside(supersededHost, journal ?? undefined, segment),
      });
      if (newerHit !== undefined) {
        logger.error(newerReaderRefusal(newerHit, childStackName, true).message);
        failures++;
        break;
      }
      reverts = new RevertWriteMarks(
        split.replay,
        stateResources,
        (l, id) => carriedCopyAt(revisionMoves, l, id),
        (l, id) => recreatedCopyAt(revisionMoves, l, id)
      );
      const result = await withNestedStackContext(childCtx, () =>
        withSkipPrefix(skipPrefix, () =>
          withStackScope(childNamingScope, () =>
            withCreateTokenLedger(childLedger, () =>
              withReplaySegmentStart(segment.timestamp, () =>
                withNestedRevertRun(runId, async (inner) => {
                  const failed = failedOps.replay.get(segment);
                  const options = {
                    afterOp: saveAfterStep,
                    concurrency: ctx.options?.concurrency,
                    stepSaved: () => !displacedUnsaved && saver.persisted(),
                    onOrphan: (record: StackOrphanRecord) => mintedOrphans.push(record),
                    onRolledBackCreate: (create: RolledBackCreate) =>
                      rolledBackCreates.push(create),
                    inlinePolicyWriters,
                    revisionMoves,
                    ...childJournalStamps(stamps, segment, failedOps.entries),
                    ...segmentCleanupOptions(
                      failed !== undefined && split.replay.length > 0,
                      supersededHost,
                      base,
                      {
                        ...segment,
                        journaled: journaledCopiesOf(journal?.segments ?? []),
                      }
                    ),
                  };
                  const below =
                    failed &&
                    (await withPrintingSecrets(
                      journaledOrphanPrintingBag(failed, stateResources),
                      () =>
                        replayFailedOperations(
                          failed,
                          stateResources,
                          childStackName,
                          execCtx,
                          options
                        )
                    ));
                  if (below && !saver.persisted()) await save();
                  if (
                    below &&
                    saver.persisted() &&
                    !displacedUnsaved &&
                    (await evidence.saveReads((id) => failed.some((op) => op.logicalId === id)))
                  ) {
                    await dropHandledChildFailedOps({
                      stateBackend: ctx.stateBackend,
                      childStackName,
                      region,
                      segment,
                      ops: failed,
                      result: below,
                      entries: failedOps.entries,
                      logger,
                    });
                  }
                  const replayed = await withPrintingSecrets(
                    journaledOrphanPrintingBag(
                      completedReplayEntries(split.replay),
                      stateResources
                    ),
                    () =>
                      replayRollback(split.replay, stateResources, childStackName, execCtx, {
                        ...options,
                        failedOperations: segment.failedOperations,
                      })
                  );
                  for (const [id, below] of inner.settled) settledBelow.set(id, below);
                  return {
                    ...replayed,
                    failures: replayed.failures + (below?.failures ?? 0),
                    warnings: replayed.warnings + (below?.warnings ?? 0) + inner.warnings,
                  };
                })
              )
            )
          )
        )
      );
      marksStale = reverts.settle(stateResources) || marksStale;
      failures += result.failures;
      warnings += result.warnings + split.displaced.length;
      recordDisplacedSkips(execCtx.recordEvent, childStackName, split.displaced);
      for (const op of split.displaced) {
        logger.warn(
          safeMsg`Nested stack ${childStackName}: ${op.logicalId} ` +
            safeMsg`${displacedOpClause(op, segment.importedResources ?? [], logger)}; ` +
            'not reverted, check that resource by hand'
        );
      }
      // An older segment must not act on a state a failed newer one left (#9435).
      if (result.failures > 0) break;
      // A copy a re-create link did not vouch for: the child keeps the step, as a failure.
      if (takeLinkSkips(execCtx)) {
        failures++;
        break;
      }
      restoredNow.set(segment, restoredByReplay(segment, stateResources));
      if (!(await keepRetained(segment))) failures++;
      // The drop carries only saved re-create links: without this run's, keep the segment.
      else if (linksUnsaved || (!displacedUnsaved && !(await evidence.save()))) {
        failures++;
        linksUnsaved = true;
      } else if (!(await evidence.markLeft(revisionMoves, segment, stateResources))) failures++;
      if (failures > 0) break;
    }
    warnings += failedOps.left.length;
    for (const op of failedOps.left) logger.warn(childFailedOpLeftWarning(op, childStackName));
    restoring = failures === 0;
    revertedClean = restoring && warnings === 0;
    noteFailures(failures);
    if (restoring) {
      const lists: Record<string, string[]> = {};
      const decided = new Set<string>();
      for (const segment of segments) {
        for (const [id, list] of Object.entries(segment.previousDependencies ?? {})) {
          if (!decided.has(id)) lists[id] = list;
          decided.add(id);
        }
        for (const op of segment.operations) decided.add(op.logicalId);
      }
      Object.assign(
        stateResources,
        withRecordedDependencies(stateResources, lists, () =>
          logger.debug(
            safeMsg`Kept the dependencies of nested stack ${shownChild} as the replay left them: the pre-run ones would form a cycle.`
          )
        )
      );
    }
    if (restoring) {
      Object.assign(stateResources, withoutUnheldVersions(stateResources, nextState()));
    }
    keyHolds.end(failures === 0);
    await childLedger.saveOutcomes();
    const recreatedSettled = restoring && execCtx.deleteMarks?.dropRecreated?.() === true;
    await save();
    saver.throwIfDeclined();
    if (linksUnsaved) {
      refuse(
        'which resources its revert re-created could not be saved to the rollback journal, so its journal is kept.'
      );
    }
    if (readsUnsaved) {
      refuse(
        'which resources its revert left in AWS and what they still read could not be saved to the rollback journal, so its state was not saved.'
      );
    }
    if (displacedUnsaved) {
      refuse('a kept access key could not be recorded, so its state was not saved.');
    }
    if (marksStale && !saver.persisted()) {
      refuse('its state, naming properties it did not send as unsettled, was not saved again.');
    }
    if (recreatedSettled && !saver.persisted()) {
      refuse('its state, naming the resources it re-created as live, was not saved.');
    }
    if (saver.persisted()) {
      await letGoTakenBackCreates(childLedger, rolledBackCreates, 0, {
        tracked: TrackedCopies.of({
          resources: stateResources,
          orphans: [...(base.orphans ?? []), ...mintedOrphans],
          supersededResources: base.supersededResources,
        }),
        providerFor: sdkProviders(execCtx.providerRegistry),
      });
    }
    if (keyHolds.keepsKeys && !saver.persisted()) {
      refuse(
        'it keeps an access key for resources that may still read it, but its state was not saved.'
      );
    }
    if (restoring && saver.persisted() && restoredOutputs && ctx.exportIndexStore) {
      await ctx.exportIndexStore.updateForStack(
        childStackName,
        region,
        importableOutputs(nextState()),
        nextState()
      );
    }
    if (warnings > 0) {
      logger.warn(
        safeMsg`Nested stack ${shownChild}: ${warnings} operation(s) were skipped with a warning during ` +
          `its revert (see above); they may need attention by hand.`
      );
    }
    if (failures > 0) {
      refuse(`${failures} of its operation(s) failed to revert (see the warnings above).`);
    }
    if (warnings > 0) run.warnings += warnings;
    else run.settled.set(logicalId, settledBelow);
    return { warnings };
  } finally {
    await ctx.lockManager.releaseLock(childStackName, region).catch((error: unknown) => {
      logger.warn(
        safeMsg`Failed to release the lock of nested stack ${shownChild}: ${errorText(error)}`
      );
    });
  }
}
