/**
 * A nested child's rollback journal across its PARENT's deploy (issue
 * [#3754](https://github.com/go-to-k/cdkd/issues/3754)).
 *
 * A nested child deploys inside its parent's `AWS::CloudFormation::Stack` row
 * and SUCCEEDS before the parent has finished. When the parent then fails and
 * reverts that row, the revert must put the child back where it was — and the
 * only record of "where it was" is the child's own completed ops. The child's
 * template cannot say it: `ctx.nestedTemplates` holds the CURRENT synth, and
 * re-deploying it over the child's just-saved state diffs `NO_CHANGE`, which is
 * how a rollback used to report the row "restored" while the child kept the
 * failed deploy's configuration.
 *
 * So the lifecycle is:
 *
 *  1. A NESTED engine that succeeds appends a `nested-pending-parent` segment
 *     (its completed ops, possibly none, plus its pre-deploy outputs) instead
 *     of deleting its journal. Older segments stay: a parent segment from an
 *     earlier failed run may still need them.
 *  2. The ROOT engine that succeeds deletes its own journal and every
 *     descendant's ({@link dropNestedChildJournals} with no run): the parent
 *     tree's baseline moved, exactly as a lone stack's success drops its whole
 *     journal. This also sweeps segments a crashed run left behind.
 *  3. A revert of the row (`NestedStackProvider.update` with
 *     `UpdateContext.replayingState`) replays the child's segments recorded
 *     under the SAME `runId` as the parent segment being replayed
 *     ({@link revertNestedChildFromJournal}); the run is carried by
 *     {@link withNestedRevertRun}, which both rollback drivers bind. The
 *     segments are NOT popped here — a partial parent rollback re-runs the
 *     row, and the replay is idempotent — but once the parent's own segment is
 *     settled, its driver drops them ({@link dropNestedChildJournals} with the
 *     run).
 *
 * Correlation is by `runId` (the top-level run's deployments id, which a child
 * engine inherits with the parent's event recorder), not by position: a child
 * that failed and rolled itself back leaves a segment the parent never reverts,
 * so "the newest child segment" is not the one a given parent segment means.
 */
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import { withPrintingSecrets } from './resource-secrets-scope.js';
import { displayPhysicalId } from '../provisioning/secret-physical-id.js';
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
import type {
  ResourceState,
  StackOrphanRecord,
  StackState,
  SupersededResourceRecord,
} from '../types/state.js';
import {
  supersededAfterRollback,
  supersededResourcesOf,
  withoutSuperseded,
} from './superseded-resources.js';
import { segmentCleanupOptions } from './rollback-executor/replay-moved-id-cleanup.js';
import {
  isMarkFor,
  journalOpPhysicalId,
  retainedOldPhysicalId,
  type ImportedResourceMark,
  splitImportedOps,
  type JournalOpIdentitySource,
  type RollbackJournalSegment,
} from '../types/rollback-journal.js';
import {
  STATE_SCHEMA_VERSION_CURRENT,
  importableOutputKeys,
  importableOutputs,
  orphansAfterRollback,
  stackInstanceIdCarriedFrom,
} from '../types/state.js';
import {
  refuseMalformedOrphanRecords,
  refuseMalformedOrphans,
  refuseMalformedState,
} from '../state/malformed-resources-bag.js';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from './rollback-executor.js';
import { createOpMasker } from './rollback-executor/names.js';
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
import {
  retryStateSaveOverOwnWrite,
  StateOverwriteRefusedError,
} from '../state/state-save-conflict.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import {
  ledgerForStack,
  withCreateTokenLedger,
} from '../provisioning/providers/create-token-ledger.js';

/** The segment reason a nested engine records on success. */
export const NESTED_PENDING_PARENT_REASON = 'nested-pending-parent' as const;

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

/** See {@link dropNestedChildJournals}: a backstop, far past any real tree. */
const MAX_NESTED_WALK_DEPTH = 32;

/** The child state key `NestedStackProvider` derives: `<parent>~<logicalId>`. */
export function nestedChildStackName(parentStackName: string, logicalId: string): string {
  return `${parentStackName}~${logicalId}`;
}

/**
 * What a nested engine journals on success beside its ops: what its record
 * PUBLISHED (`outputs` / `exportNames`) and what it READ across stacks
 * (`imports` / `outputReads`) before this deploy. The ops restore resources;
 * these restore the rest of the record, and the reads also feed the replay's
 * cross-region secret refusal (issue #2057), which would otherwise see only
 * the reads of the deploy being undone. Copied, never aliased.
 */
export function nestedPendingSnapshot(
  state: Pick<StackState, 'outputs' | 'exportNames' | 'imports' | 'outputReads'>,
  /**
   * This deploy's export-name verdict over a name the previous record
   * exported (go-to-k/cdkd#4043 Phase C): `true` refuses it. A refused name is left out of the
   * snapshot, key and export alike, so a revert of the child cannot
   * re-persist or republish an alias an older binary wrote that spells a
   * `NoEcho` value. The cost, fail-closed: a refused name that is also an
   * output NAME loses its value on that revert until the next deploy.
   */
  refusesExportName: (name: string) => boolean
): Pick<RollbackJournalSegment, 'previousOutputs' | 'previousCrossStackReads'> {
  const outputs: Record<string, unknown> = {
    ...(isPlainRecord(state.outputs) ? state.outputs : {}),
  };
  let exportNames = Array.isArray(state.exportNames) ? [...state.exportNames] : undefined;
  const refused = new Set(importableOutputKeys(state).filter((name) => refusesExportName(name)));
  if (refused.size > 0) {
    for (const name of refused) Reflect.deleteProperty(outputs, name);
    if (exportNames !== undefined) exportNames = exportNames.filter((name) => !refused.has(name));
  }
  return {
    previousOutputs: {
      outputs,
      ...(exportNames !== undefined && { exportNames }),
    },
    previousCrossStackReads: {
      ...(Array.isArray(state.imports) && { imports: [...state.imports] }),
      ...(Array.isArray(state.outputReads) && { outputReads: [...state.outputReads] }),
    },
  };
}

/**
 * go-to-k/cdkd#4523: a DISPLACED op's physical id as a plan or warn line may
 * print it — through the same per-op masker every replay line goes through
 * (`createOpMasker`, go-to-k/cdkd#4037), since a physical id can be derived
 * from a secret (a name built from a `{{resolve:...}}` value). The journal's
 * bags hold the reference, not the plaintext, so `addNamed` masks the id
 * whenever a recorded name is secret-derived. `undefined` when none recorded.
 */
export function displacedPhysicalIdShown(
  op: DisplacedOp,
  logger: Logger,
  physicalId: string | undefined = journalOpPhysicalId(op),
  /**
   * The type of the resource `physicalId` names, which decides how a secret
   * id is shown (go-to-k/cdkd#6716): the op's own by default, the OLD
   * record's for a replacement's old id.
   */
  idType: unknown = op.resourceType
): string | undefined {
  if (physicalId === undefined) return undefined;
  const masker = createOpMasker(logger, new Map());
  for (const properties of [op.properties, op.attemptedProperties, op.previousState?.properties]) {
    if (properties === undefined) continue;
    masker.addNamed({
      resourceType: op.resourceType,
      properties,
      logicalId: op.logicalId,
      physicalIds: [physicalId],
    });
  }
  // `displaySafe` strips control characters and never truncates, so a long
  // ARN is named whole.
  return displaySafe(String(masker.mask(String(displayPhysicalId(idType, physicalId)))));
}

/** A journal op as the displaced-op lines read it. */
export type DisplacedOp = JournalOpIdentitySource & {
  properties?: Record<string, unknown> | undefined;
  attemptedProperties?: Record<string, unknown> | undefined;
  previousState?:
    | {
        properties?: unknown;
        physicalId?: unknown;
        resourceType?: unknown;
      }
    | undefined;
};

/**
 * go-to-k/cdkd#4523: what a DISPLACED op left behind, as one clause naming the
 * resource to check (masked, {@link displacedPhysicalIdShown}). Decided from
 * the segment's `marks`, not the op alone: only when the import adopted the
 * op's OWN (new) resource while its OLD one was kept alive is the old one
 * named. Every other displaced op — an import of the old resource back
 * included — names its own resource, the one left running.
 */
export function displacedOpClause(
  op: DisplacedOp,
  marks: readonly ImportedResourceMark[],
  logger: Logger
): string {
  const retainedOld = retainedOldPhysicalId(op);
  if (retainedOld !== undefined && marks.some((m) => isMarkFor(m, op))) {
    const shownOld = displacedPhysicalIdShown(
      op,
      logger,
      retainedOld,
      op.previousState?.resourceType ?? op.resourceType
    );
    // Only a completed op of a current binary records whether it kept the old
    // resource (`retainedOldPhysicalId`); otherwise say it MAY have.
    const kept =
      op.oldResourceRetained === true
        ? 'but kept it (UpdateReplacePolicy: Retain)'
        : op.oldResourceMaySurvive === 'deferred'
          ? 'and may have kept it (its delete waits for the deploy to succeed)'
          : op.oldResourceMaySurvive !== undefined
            ? 'and may have kept it (its delete was not confirmed)'
            : 'and may have kept it (the journal records no verdict)';
    return (
      `replaced ${shownOld} ${kept}; cdkd import adopted the replacement, so ${shownOld} ` +
      `is left untracked`
    );
  }
  const shownId = displacedPhysicalIdShown(op, logger);
  return shownId !== undefined
    ? `recorded ${shownId}, which cdkd import has since replaced under this id`
    : 'recorded no physical id, and cdkd import has since put another resource under this id';
}

/**
 * go-to-k/cdkd#4523: record a `ROLLBACK_RESOURCE_SKIPPED` event for each op a
 * `cdkd import` DISPLACED (`splitImportedOps`), the same durable event every
 * other warned skip records (`recordRollbackSkip`): the replay never sees these
 * ops, so it records nothing for them. Like that event, it carries no physical
 * id — one here would point a cleanup pass at a resource no record names.
 */
export function recordDisplacedSkips(
  recordEvent: RollbackExecutorContext['recordEvent'],
  stackName: string,
  ops: ReadonlyArray<
    Pick<CompletedOperation, 'logicalId' | 'resourceType' | 'changeType' | 'provisionedBy'>
  >
): void {
  for (const op of ops) {
    recordEvent?.({
      eventType: 'ROLLBACK_RESOURCE_SKIPPED',
      stackName,
      operation: op.changeType,
      logicalId: op.logicalId,
      resourceType: op.resourceType,
      ...(op.provisionedBy && { provisionedBy: op.provisionedBy }),
      reason:
        'cdkd import has since put another resource under this logical id, so the op was not ' +
        'reverted; check the resource it recorded by hand',
    });
  }
}

/**
 * The nested-stack rows a replay of `ops` reverts IN PLACE: the
 * `AWS::CloudFormation::Stack` UPDATEs. A CREATE's revert destroys the child,
 * whose journal goes with its state, and a DELETE is not restorable.
 */
export function revertedNestedRowIds(
  ops: ReadonlyArray<{ logicalId: string; resourceType: string; changeType: string }>
): string[] {
  return ops
    .filter((op) => op.resourceType === NESTED_STACK_TYPE && op.changeType === 'UPDATE')
    .map((op) => op.logicalId);
}

/**
 * The nested rows whose child replay COMPLETED in a scope — no op failed and
 * none was skipped — each mapped to the grandchildren ITS replay completed.
 * Only these have pending segments a settled rollback may drop: a row the
 * replay skipped never reached the provider, and a child replay that skipped
 * an op leaves its record for inspection.
 */
export type SettledNestedRows = Map<string, SettledNestedRows>;

/**
 * The parent run a rollback is replaying, plus what the child reverts inside
 * it reported. `runId` is `undefined` when the deploy had no event recorder;
 * a revert refuses that (a runId-less segment would match every other one).
 * The SCOPE being absent is the other case — no rollback driver bound it.
 */
export interface NestedRevertRun {
  readonly runId: string | undefined;
  /** Filled by each child revert that completed in this scope. */
  readonly settled: SettledNestedRows;
  /**
   * Ops the child replays in this scope skipped with a warning. The drivers
   * add it to their own warning count, since the executor counts a nested
   * row's `partial` outcome as a success.
   */
  warnings: number;
}

const revertRunStorage = new AsyncLocalStorage<NestedRevertRun>();

/**
 * Bind the parent run being replayed around a `replayRollback` call. `fn`
 * receives the scope, so the driver can read what the child reverts reported
 * once the replay returns.
 */
export function withNestedRevertRun<T>(
  runId: string | undefined,
  fn: (run: NestedRevertRun) => T
): T {
  const run: NestedRevertRun = { runId, settled: new Map(), warnings: 0 };
  return revertRunStorage.run(run, () => fn(run));
}

/** The run bound by {@link withNestedRevertRun}, or `undefined` outside one. */
export function getNestedRevertRun(): NestedRevertRun | undefined {
  return revertRunStorage.getStore();
}

function errorText(error: unknown): string {
  return displaySafe(describeAwsFailure(error).detail);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Delete the rollback journal of every nested descendant of `resources`, the
 * ROOT deploy having succeeded: the tree's baseline moved, exactly as a lone
 * stack's success drops its whole journal. Depth-first.
 *
 * The delete is unconditional but for `beforeDelete` — no load of its own —
 * so a journal that no longer parses (a newer `journalVersion`, a planted
 * body) is removed too, and the
 * noncurrent-version purge `deleteRollbackJournal` carries runs even when no
 * current object is left.
 *
 * Best-effort and never throws: the deploy that calls it already succeeded,
 * and a journal left behind is inert to every parent revert (they select by
 * run) until the next successful root deploy sweeps it. Each delete takes the
 * CHILD's lock: a direct `cdkd rollback <parent>~<child>` holds only that one,
 * and a lock that cannot be taken leaves the journal for the next sweep.
 */
export async function dropNestedChildJournals(args: {
  stateBackend: S3StateBackend;
  lockManager: JournalLock;
  parentStackName: string;
  region: string;
  resources: Record<string, ResourceState> | undefined;
  logger: Pick<Logger, 'debug' | 'warn'>;
  /**
   * Run under the child's lock before its journal is deleted, with the
   * child's record re-read under that lock (undefined when it cannot be
   * read or is not the child's); `false` keeps the
   * journal (go-to-k/cdkd#4600: a proven orphan it still records was not
   * deleted).
   */
  beforeDelete?: (
    child: string,
    state: StackState | undefined,
    /** The re-read record's etag, for a save under the same lock (go-to-k/cdkd#6314). */
    etag?: string
  ) => Promise<boolean>;
  /**
   * Run under the child's lock when its journal delete fails (throws or
   * reports `false`), so a caller
   * can strip what `beforeDelete` settled from the journal that survives.
   */
  onDeleteFailed?: (child: string) => Promise<void>;
  /** Internal: how deep the walk already is. */
  depth?: number;
}): Promise<void> {
  const { stateBackend, parentStackName, region, resources, logger } = args;
  const depth = args.depth ?? 0;
  if (!isPlainRecord(resources)) return;
  if (depthExceeded(depth, parentStackName, logger)) return;
  for (const [logicalId, record] of Object.entries(resources)) {
    if (!isPlainRecord(record) || record['resourceType'] !== NESTED_STACK_TYPE) continue;
    const child = nestedChildStackName(parentStackName, logicalId);
    try {
      const data = await stateBackend.getState(child, region);
      // Recurse only into a record that IS this child's: one whose body names
      // another stack is not evidence of what `<child>` contains.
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
        });
      }
    } catch (error) {
      warnUncleared(logger, child, error);
    }
    // Outside the state read's `try`: a child whose state.json cannot be read
    // (so its descendants cannot be walked) still has its OWN journal deleted.
    try {
      const deleted = await withChildLock(args.lockManager, child, region, logger, async () => {
        if (args.beforeDelete) {
          // Re-read under the lock: what decides whether a record owns a
          // resource must be the record no other command can be rewriting.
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
        // The backend REPORTS a failed DeleteObject as `false` (it has warned).
        if (gone === false) {
          await args.onDeleteFailed?.(child);
          return false;
        }
        return true;
      });
      if (deleted) {
        logger.debug(safeMsg`Deleted the rollback journal of nested stack ${displaySafe(child)}`);
      }
    } catch (error) {
      warnUncleared(logger, child, error);
    }
  }
}

/**
 * go-to-k/cdkd#6314: the ROOT's success writes onto a nested child's records
 * the full dependency lists its template derives, which the child's own
 * success could only trim (a failed parent may still have reverted it). Read
 * from this run's newest `nested-pending-parent` segment, out of the journal
 * the success settle already loaded; saved under the child's lock the caller
 * holds, over the etag read under it. Nothing is written when the lists are
 * already held or would record a dependency cycle. Best-effort.
 */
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

/** `child`'s record (and etag) when it reads as its own, else undefined (never throws). */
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
    // Unreadable: the caller treats it as a record that may own anything.
  }
  return undefined;
}

/**
 * Drop the `nested-pending-parent` segments of run `runId` from the children
 * in `settled` — the rows whose child replay COMPLETED in the rollback being
 * settled (see {@link SettledNestedRows}) — and, recursively, from the
 * grandchildren each of those replays completed.
 *
 * Deliberately narrow. A child row the rollback did not revert (a failed
 * nested deploy is a failed row, and a skipped revert never reached the
 * provider) keeps its journal, and a child whose replay skipped an op keeps
 * its record for inspection.
 * Only PENDING segments go: a child's own failure segment of the same run is
 * what `cdkd rollback <parent>~<child>` (and `--revert-failed`) needs.
 *
 * Call it only once the rollback is SETTLED (its state saved, its own segment
 * popped or re-recorded), so a rollback that cannot persist still finds these
 * segments when it is re-run. A runId-less run drops nothing. Best-effort and
 * never throws; each drop takes the child's lock.
 */
export async function dropSettledNestedJournals(args: {
  stateBackend: S3StateBackend;
  lockManager: JournalLock;
  parentStackName: string;
  region: string;
  settled: SettledNestedRows;
  runId: string | undefined;
  logger: Pick<Logger, 'debug' | 'warn'>;
  /** Internal: how deep the walk already is. */
  depth?: number;
}): Promise<void> {
  const { stateBackend, parentStackName, region, runId, logger } = args;
  const depth = args.depth ?? 0;
  if (runId === undefined) return;
  if (depthExceeded(depth, parentStackName, logger)) return;
  const isSettled = (segment: RollbackJournalSegment): boolean =>
    segment.runId === runId && segment.reason === NESTED_PENDING_PARENT_REASON;
  for (const [logicalId, grandchildren] of args.settled) {
    const child = nestedChildStackName(parentStackName, logicalId);
    if (grandchildren.size > 0) {
      await dropSettledNestedJournals({
        ...args,
        parentStackName: child,
        settled: grandchildren,
        depth: depth + 1,
      });
    }
    try {
      const removed = await withChildLock(args.lockManager, child, region, logger, () =>
        stateBackend.dropRollbackJournalSegments(child, region, isSettled)
      );
      if (removed > 0) {
        logger.debug(
          safeMsg`Dropped ${removed} settled rollback journal segment(s) of ${displaySafe(child)}`
        );
      }
    } catch (error) {
      warnUncleared(logger, child, error);
    }
  }
}

/** The part of `LockManager` the journal maintenance needs. */
export type JournalLock = Pick<LockManager, 'acquireLockWithRetry' | 'releaseLock'>;

/** Run `fn` holding `child`'s lock; the release never throws out. */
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

/**
 * Every level lengthens the key (`<parent>~<id>`), so a real tree ends where a
 * child has no state. The bound is for a record that names ITSELF again (a
 * hand-edited or planted state), which would otherwise walk forever.
 */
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
 * Put a nested child back to the state it held before the parent run `runId`
 * touched it, by replaying the child's own journal segments for that run —
 * NEVER by re-deploying a template (see the module doc).
 *
 * `ctx` is the context of the PARENT whose row is being reverted. Works in a
 * destroy-mode context too (standalone `cdkd rollback` carries no templates),
 * since nothing here reads one.
 *
 * THROWS, so the caller's row revert FAILS rather than reporting a restore
 * that did not happen, when: the run has no id; there is no child state; the
 * child journal holds no segment for the run (it was never retained — a
 * journal written by an older cdkd — or it was removed by hand); or any
 * replayed op failed. The child's outputs and reads are restored, and its
 * exports republished, only when no op failed.
 *
 * Returns how many ops the replay (grandchildren included) SKIPPED with a
 * warning. Zero registers this row in `run.settled`, so the settled rollback
 * may drop its pending segments; anything else is added to `run.warnings`
 * and the segments are left for inspection. (Not for a re-run: the parent's
 * segment is popped all the same, so the record becomes an orphan that the
 * next direct rollback of the child discards, or the next successful
 * top-level deploy deletes.) The segments are never dropped here.
 */
export async function revertNestedChildFromJournal(args: {
  ctx: NestedStackProviderContext;
  logicalId: string;
  childStackName: string;
  region: string;
  run: NestedRevertRun;
  logger: Logger;
  /**
   * The producer-region evidence of the replay reverting this row — the
   * parent's, its ancestors' included (go-to-k/cdkd#4174). Absent reads as
   * INCOMPLETE, so the child refuses every region-less secret reference.
   */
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

  // A runId-less segment matches every other runId-less one, so a run with no
  // id cannot select "the segments of this deploy".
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
    // The same account fields `NestedStackProvider.delete` hands the child's
    // refusal, so the pasteable commands read the bucket this run read
    // (go-to-k/cdkd#3909).
    const refusalRecovery = {
      profile: ctx.destroyOptions?.profile,
      stateBucket: ctx.stateBucket,
      statePrefix: ctx.destroyOptions?.statePrefix,
    };
    refuseMalformedState(base, childStackName, region, refusalRecovery);
    refuseMalformedOrphans(base, childStackName, region, refusalRecovery);
    refuseMalformedOrphanRecords(base, childStackName, region, refusalRecovery);
    // go-to-k/cdkd#5064: the CHILD's own lifetime, not the parent's scope.
    const childNamingScope = nameScopeOf(
      childStackName,
      stackInstanceIdOf(base, displayStackName(childStackName)),
      base
    );

    const journal = await ctx.stateBackend.loadRollbackJournal(childStackName, region);
    const segments = (journal?.segments ?? []).filter((segment) => segment.runId === runId);
    if (segments.length === 0) {
      refuse(
        'its rollback journal holds no segment for this deploy run, so there is no record of ' +
          'what it held before.'
      );
    }

    const stateResources: Record<string, ResourceState> = { ...base.resources };
    const mintedOrphans: StackOrphanRecord[] = [];
    // go-to-k/cdkd#5064: the CREATEs the replay took back, read by every save as
    // it stands (as `mintedOrphans`), so each retires its generation.
    const rolledBackCreates: RolledBackCreate[] = [];
    // go-to-k/cdkd#5064: the new resources a renamed reversal's deferred
    // delete has yet to remove, kept in every save meanwhile.
    const supersededHost: { supersededResources?: SupersededResourceRecord[] } = {};
    // The OLDEST segment of the run that CARRIES a snapshot is the child
    // before this run touched it. Not `segments[0]` blindly: in a run where the
    // child failed and rolled itself back before a later attempt succeeded,
    // the oldest segment is its own failure segment, which carries none.
    const restoredOutputs = segments.find((s) => s.previousOutputs)?.previousOutputs;
    const restoredReads = segments.find((s) => s.previousCrossStackReads)?.previousCrossStackReads;
    let currentEtag = stateData!.etag;
    let persisted = false;
    // Off during the replay: the per-op saves record the resources only, and
    // the outputs / reads are restored only once no op has failed — otherwise
    // consumers would read the pre-run exports over resources that still hold
    // the failed deploy's configuration.
    let restoring = false;
    // `skippedOutputs` is dropped for the reason `cdkd rollback`'s own save
    // drops it: the replay can change what an output reads.
    const { skippedOutputs: _dropped, ...carried } = withoutSuperseded(base);
    const next = (): StackState => ({
      ...carried,
      // The superseded entries are `supersededAfterRollback`'s to write.
      ...stackInstanceIdCarriedFrom(withoutSuperseded(base)),
      ...supersededAfterRollback(base, supersededHost, stateResources),
      version: STATE_SCHEMA_VERSION_CURRENT,
      region,
      resources: { ...stateResources },
      ...orphansAfterRollback(base, mintedOrphans),
      // go-to-k/cdkd#5064: what the rollback left in AWS is not taken back.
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
    // A restored field the snapshot does NOT carry must leave the record with
    // it: outputs and `exportNames` travel together, and a read the pre-run
    // record did not hold is the undone deploy's, not the child's.
    const nextState = (): StackState => {
      const state = next();
      if (!restoring) return state;
      if (restoredOutputs && !restoredOutputs.exportNames) delete state.exportNames;
      // State schema v12: the restored bag is the pre-run one, and the carried
      // provenance describes the undone deploy's; no record of the restored
      // bag's provenance exists, so none is kept (absent: not known).
      if (restoredOutputs) delete state.outputReferenceProvenance;
      if (restoredReads && !restoredReads.imports) delete state.imports;
      if (restoredReads && !restoredReads.outputReads) delete state.outputReads;
      return state;
    };
    // Best-effort, mirroring `cdkd rollback`: the AWS revert already happened,
    // so a failed save is a warning, not a failed revert. Except a record
    // another process wrote under this one (go-to-k/cdkd#7523): no later save
    // lands on it, and the row fails below so the journal re-runs the revert.
    let declinedRewrite: string | undefined;
    const save = async (): Promise<void> => {
      persisted = false;
      if (declinedRewrite !== undefined) return;
      try {
        currentEtag = await ctx.stateBackend.saveState(childStackName, region, nextState(), {
          ...(currentEtag !== undefined && { expectedEtag: currentEtag }),
        });
        persisted = true;
      } catch {
        try {
          // go-to-k/cdkd#7523: only over this process's own last write.
          currentEtag = await retryStateSaveOverOwnWrite(
            ctx.stateBackend,
            childStackName,
            region,
            nextState()
          );
          persisted = true;
        } catch (retryError) {
          if (retryError instanceof StateOverwriteRefusedError) {
            declinedRewrite = errorText(retryError);
          }
          logger.warn(
            safeMsg`Failed to persist the state of nested stack ${shownChild} after reverting it: ` +
              safeMsg`${errorText(retryError)}. The resources were reverted in AWS.`
          );
        }
      }
    };

    // The UNION of the record and the pre-run reads: `base` was saved by the
    // deploy being undone and holds only ITS reads, while the replay restores
    // values the pre-run reads produced (issue #2057's refusal needs them).
    // Then the parent's (go-to-k/cdkd#4174): a child receives a parent's
    // cross-region value only as a Parameter, which its own reads do not record.
    const producerRegions = inheritProducerRegions(
      producerRegionsFromState({
        imports: [...(base.imports ?? []), ...(restoredReads?.imports ?? [])],
        outputReads: [...(base.outputReads ?? []), ...(restoredReads?.outputReads ?? [])],
      }),
      args.inheritedProducerRegions
    );
    const execCtx: RollbackExecutorContext = {
      providerRegistry: ctx.providerRegistry,
      // go-to-k/cdkd#6399: a later deploy may have deleted a deferred old resource.
      supersededResources: supersededResourcesOf(base),
      region,
      logger,
      ...(ctx.options?.eventRecorder && {
        // go-to-k/cdkd#3869: masked by the printing bag bound around the
        // replay below, as its log lines are.
        recordEvent: (event) =>
          ctx.options!.eventRecorder!.record(maskEventTextWithBoundBags(event)),
      }),
      finalSnapshotClients: ctx.options?.finalSnapshotClients,
      skipFinalSnapshot:
        ctx.options?.skipFinalSnapshot === true || ctx.destroyOptions?.skipFinalSnapshot === true,
      // go-to-k/cdkd#4703: `cdkd rollback --remove-protection` reaches a protected resource the
      // failed deploy created inside this child. Read from `destroyOptions` alone, which `cdkd
      // rollback` sets only on that flag; never from `ctx.options`: a deploy's automatic rollback,
      // the other driver of this replay, carries the deploy's context, which has no such flag. The
      // foreign-holder scan travels with it, scoped to the CHILD: its own record is not "another
      // stack", every other one is. Only a journaled orphan's delete asks it, and this replay
      // passes completed ops alone, so today it guards nothing but a future failed-ops arm.
      ...(ctx.destroyOptions?.removeProtection === true && {
        removeProtection: true,
        foreignHolder: makeForeignHolderScan(ctx.stateBackend)({
          stackName: childStackName,
          region,
        }),
      }),
      importedProducerRegions: producerRegions.regions,
      producerRegionsIncomplete: !producerRegions.complete,
      // No `--orphan` reaches this replay: the flag feeds only the replay of
      // the stack it is run on (go-to-k/cdkd#3845).
      nestedChildRevert: true,
      maskStackSecretNames: stackSecretNamesMasker(stateResources, undefined), // #6772
    };
    // The child is the "parent" of its own rows: a grandchild row reverted by
    // this replay derives `<child>~<Grandchild>` from here. No templates — a
    // revert never deploys one.
    const childCtx: NestedStackProviderContext = {
      ...ctx,
      parentStackName: childStackName,
      parentRegion: region,
      nestedTemplates: undefined,
    };

    let failures = 0;
    let warnings = 0;
    // go-to-k/cdkd#4225: one record of completed writes across the segments.
    const inlinePolicyWriters = new RollbackInlinePolicyWriters();
    // The grandchildren THIS replay completed, merged over its segments.
    const settledBelow: SettledNestedRows = new Map();
    // go-to-k/cdkd#6621: who holds each bucket survivor, before any revert writes.
    await snapshotSegmentSurvivors(execCtx, segments);
    for (let s = segments.length - 1; s >= 0; s--) {
      const segment = segments[s]!;
      // Issue #4018: the child's segment was written by the same deploy run as
      // the parent's, under the prefix flag it records; a segment an older cdkd
      // wrote keeps the enclosing scope (the parent replay's).
      const skipPrefix = segment.skipPrefix ?? getCurrentSkipPrefix();
      // go-to-k/cdkd#4523: an id `cdkd import` adopted after the segment was
      // recorded is left alone; an op of it that recorded ANOTHER resource
      // (displaced by the import) is a warning, since nothing reverts it.
      const split = splitImportedOps(segment.operations, segment);
      const result = await withNestedStackContext(childCtx, () =>
        withSkipPrefix(skipPrefix, () =>
          withStackScope(childNamingScope, () =>
            // go-to-k/cdkd#4438: the CHILD's own create-token ledger, not the
            // parent's the enclosing replay bound.
            withCreateTokenLedger(ledgerForStack(ctx.stateBackend, childStackName, region), () =>
              withNestedRevertRun(runId, async (inner) => {
                // go-to-k/cdkd#3869: the child's completed ops revert under a
                // PRINTING bag judged from their journal entries and the
                // child's records, as the parent's do: a provider's delete of
                // a resource named from a secret prints its name otherwise.
                const replayed = await withPrintingSecrets(
                  journaledOrphanPrintingBag(completedReplayEntries(split.replay), stateResources),
                  () =>
                    replayRollback(split.replay, stateResources, childStackName, execCtx, {
                      afterOp: save,
                      onOrphan: (record) => mintedOrphans.push(record),
                      onRolledBackCreate: (create) => rolledBackCreates.push(create),
                      inlinePolicyWriters,
                      failedOperations: segment.failedOperations,
                      // go-to-k/cdkd#6120: a settled id leaves the loaded base too.
                      ...segmentCleanupOptions(false, supersededHost, base),
                    })
                );
                for (const [id, below] of inner.settled) settledBelow.set(id, below);
                return { ...replayed, warnings: replayed.warnings + inner.warnings };
              })
            )
          )
        )
      );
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
    }
    restoring = failures === 0;
    // go-to-k/cdkd#6314: the dependency ids the child's success trimmed from
    // records no op rewrote, as the run first found them. Only once nothing failed, as the outputs: a record a failed op
    // left on the new template could otherwise close a cycle with one.
    if (restoring) {
      // Oldest first; a record an op of the run touched is decided there:
      // the replay put that op's previous record back, and a later segment's
      // list is the run's own.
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
    await save();
    if (declinedRewrite !== undefined) {
      // Not `refuse`: its text says the child was not reverted, and it was.
      throw markNonRetryable(
        new Error(
          `Cannot record the revert of nested stack ${shownChild} (row ${displayIdent(logicalId)}): ` +
            `${declinedRewrite}. Its resources were reverted in AWS, but its state record does not ` +
            `say so. Re-run the rollback once no other cdkd process is working on this stack (its ` +
            `journal is kept).`
        )
      );
    }
    // Only what was PERSISTED is published: the index must not serve outputs
    // the child's record does not hold.
    if (restoring && persisted && restoredOutputs && ctx.exportIndexStore) {
      await ctx.exportIndexStore.updateForStack(
        childStackName,
        region,
        importableOutputs(nextState())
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
