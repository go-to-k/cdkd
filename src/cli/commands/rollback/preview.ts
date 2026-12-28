import {
  childFailedOpLeftWarning,
  nestedChildFailedOps,
} from '../../../deployment/nested-child-failed-ops.js';
import { logicalIdShown, resourceTypeShown } from '../../../provisioning/composite-id.js';
import { plainOrDescribed } from '../../../utils/pasteable-command.js';
import {
  createRefusedForTakenName,
  nameTakenCreateNote,
} from '../../../deployment/rollback-executor/plan/name-taken-create.js';
import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import { plannedFinalSnapshotRefused } from '../../../provisioning/final-snapshot.js';
import {
  nestedChildStackName,
  newerJournalIds,
  revertedNestedRowIds,
} from '../../../deployment/nested-child-journal.js';
import { isNestedRecordName } from '../../../state/nested-stack-name.js';
import { isReplacementOp, orphanReaders } from '../../../deployment/rollback-executor/plan.js';
import { isCustomResourceType } from '../../../deployment/export-change-guard.js';
import {
  dropHeldSuperseded,
  supersededResourcesOf,
} from '../../../deployment/superseded-resources.js';
import type {
  CompletedOperation,
  FailedOperation,
} from '../../../deployment/rollback-executor/types.js';
import {
  PlannedRepoints,
  predictHolds,
  repointReplacesLabel,
  writesUnknownIds,
  type PlannedHold,
  type PlannedReader,
} from './preview-holds.js';
import {
  planRollback,
  planFailedOps,
  recheckFailedPlan,
  recordUnderIdIsNotOwn,
  withPreviousPolicies,
  type RollbackPlanItem,
  type FailedOpPlanItem,
} from '../../../deployment/rollback-executor.js';
import type { ResourceState, SupersededResourceRecord } from '../../../types/state.js';
import { splitImportedOps } from '../../../types/rollback-journal.js';
import { malformedJournalText, STATE_NOT_READ } from '../../../deployment/unsettled-key-holds.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import { asIsMessage, isPasteableIdent, safeMsg } from '../../../utils/display-safe.js';
import type { StateSetup } from '../state.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import type { RollbackJournal } from '../../../types/rollback-journal.js';
import {
  backendErrorText,
  nestedNameDescribedNote,
  safe,
  actionLabel,
  importedOpLabel,
  displacedOpLabel,
  failedOpsToReplay,
  failedActionLabel,
  repointLabel,
} from './render.js';
import type { RollbackOptions } from './options.js';
import {
  newerReaderHit,
  newerReaderRefusal,
} from '../../../deployment/rollback-executor/newer-readers-preflight.js';
import {
  leftNewCopies,
  noteLeftCopies,
  takeLeftCopies,
  loadNewerSegmentMoves,
  loadSegmentMoves,
  replayMovesOf,
  withRevisionReaderProperties,
  type RevisionMoves,
} from '../../../deployment/rollback-executor/revision-readers.js';

export interface RollbackPlanPreviewContext {
  journal: RollbackJournal;
  logger: ConsoleLogger;
  options: RollbackOptions;
  inSegmentScope: <T>(segment: { skipPrefix?: boolean }, fn: () => Promise<T>) => Promise<T>;
  planStateView: Record<string, ResourceState>;
  /** The record's `supersededResources`: a listed copy reading a new copy holds its reversal. */
  listedCopies?: readonly SupersededResourceRecord[];
  providerRegistry: ProviderRegistry;
  region: string;
  setup: StateSetup;
  stackName: string;
  orphanLogicalIds: Set<string>;
}

export async function printRollbackPlanSegments(ctx: RollbackPlanPreviewContext): Promise<void> {
  const {
    journal,
    logger,
    options,
    inSegmentScope,
    planStateView,
    providerRegistry,
    region,
    setup,
    stackName,
    orphanLogicalIds,
  } = ctx;
  const moves: RevisionMoves = new Map();
  const repoints = new PlannedRepoints(journal.segments, moves);
  const childViews = new Map<string, Record<string, ResourceState>>();
  const childMoves = new Map<string, RevisionMoves>();
  // The op ids each pop carries onto the next older segment.
  const poppedIds = new Set<string>();
  const orphanedReaders = orphanReaders(journal.segments, planStateView, orphanLogicalIds);
  const journalOps = journal.segments.flatMap((segment) => segment.operations);
  // The run's listed copies, which a reversal that keeps its new copy adds to.
  // As `recordsToReplay` before the run's first step: a copy a record holds is no longer listed.
  const listedRows = rowsAtStart(ctx.listedCopies, planStateView);
  // Set once a row the run decides at run time is planned: older segments then show every delete.
  let undecided = false;
  // Set once a move decides a segment's newer-reader check: the plan then walks what main never
  // walked, so it must not ask AWS anything whose answer the run reuses.
  let guessed = false;
  // Main's own `undecided`, set only by a row decided at run time: where main's plan stops.
  let mainUndecided = false;
  const wrote = { value: false };
  for (let s = journal.segments.length - 1; s >= 0; s--) {
    const segment = journal.segments[s]!;
    // A newer row decided at run time decides what this segment's ops meet: show their worst case.
    let tail = undecided;
    logger.info(
      `\n  Segment ${s + 1}/${journal.segments.length} (${safe(segment.reason)}${segment.runId ? `, run ${safe(segment.runId)}` : ''}):`
    );
    const failedOps = splitImportedOps(segment.failedOperations ?? [], segment);
    const completedOps = splitImportedOps(segment.operations, segment, orphanLogicalIds);
    loadSegmentMoves(moves, segment);
    repoints.nextSegment();
    const startView = { ...planStateView };
    // As the run's pending set: only a completed op replays its moved record itself. A failed,
    // left or displaced op's resource is swept like any other reader.
    const segmentIds = new Set(completedOps.replay.map((op) => op.logicalId));
    const failedToReplay = failedOpsToReplay(
      failedOps.replay,
      options.revertFailed === true,
      orphanLogicalIds
    );
    const newerIds = new Set([...poppedIds, ...(segment.supersededLogicalIds ?? [])]);
    const newerHit = newerReaderHit({
      operations: completedOps.replay,
      failedOperations: failedToReplay,
      stateResources: planStateView,
      newerIds,
      orphanLogicalIds,
      moves,
      orphanedReaders,
    });
    // A move may change what this segment's ops or a newer segment's resources read, so the
    // check's verdict is the run's: show it as possible, and from here every op's worst case.
    const moveDecides = repoints.mayDecideNewerCheck(newerIds, [
      ...segment.operations,
      ...(segment.failedOperations ?? []),
    ]);
    if (newerHit !== undefined) {
      const refusal = newerReaderRefusal(
        newerHit,
        stackName,
        isNestedRecordName(stackName)
      ).message;
      if (!undecided && !moveDecides) {
        logger.info(safeMsg`    REFUSED: ${asIsMessage(refusal)}`);
        break;
      }
      // What a newer segment's undecided row leaves decides whether this one runs: show its ops.
      logger.info(safeMsg`    May be REFUSED at run time: ${asIsMessage(refusal)}`);
    } else if (moveDecides) logger.info(MOVED_REFUSAL);
    else if (undecided && newerIds.size > 0) logger.info(UNDECIDED_REFUSAL);
    // Main stops at a refusal it does not hold as undecided, so it never asks AWS about this or an
    // older segment's ops; past any other check main asks, and the run reuses what it leaves.
    if (newerHit !== undefined && !mainUndecided) guessed = true;
    if (moveDecides && !undecided) {
      undecided = true;
      tail = true;
    }
    for (const op of segment.operations) poppedIds.add(op.logicalId);
    for (const id of segment.supersededLogicalIds ?? []) poppedIds.add(id);
    for (const op of [...failedOps.imported, ...completedOps.imported]) {
      logger.info(importedOpLabel(op));
    }
    for (const op of [...failedOps.displaced, ...completedOps.displaced]) {
      logger.info(displacedOpLabel(op, segment));
    }
    let failedPlanFails = false;
    let failedMoved = false;
    if (failedOps.replay.length > 0) {
      if (failedToReplay.length > 0) {
        // Past a verdict only the run decides, the plan asks AWS nothing: the re-check notes what
        // it proves on the op, which the run reads, and main never asks it here.
        const failedPlan = await inSegmentScope(segment, async () =>
          guessed
            ? planFailedOps(failedToReplay, planStateView, moves)
            : recheckFailedPlan(
                planFailedOps(failedToReplay, planStateView, moves),
                planStateView,
                {
                  providerRegistry,
                  region,
                  logger,
                }
              )
        );
        // The failed pass moves what it re-creates before the sweep meets its own skipped rows.
        const failedReached = repoints.note(
          failedPlan.map((item) => item.op),
          planStateView,
          new Set(),
          true
        );
        for (const item of failedPlan) {
          const reader = repoints.reaches(item.op, startView[item.op.logicalId]);
          if (tail) {
            logger.info(undecidedLabel(item.op));
            // What the plan knows of the row stays shown, bar a skip a move makes false.
            if (reader === undefined || !repointReplacesLabel(item.action)) {
              logger.info(failedActionLabel(item, options.skipFinalSnapshot === true, failedPlan));
            }
          } else if (reader === undefined || !repointReplacesLabel(item.action)) {
            logger.info(failedActionLabel(item, options.skipFinalSnapshot === true, failedPlan));
          }
          if (reader !== undefined) logger.info(repointLabel(reader, reader.upstreams));
          if (
            (tail || !item.action.startsWith('skip-')) &&
            revertedNestedRowIds([item.op]).length > 0
          ) {
            for (const line of await previewNestedChildRevert(
              setup.stateBackend,
              nestedChildStackName(stackName, item.op.logicalId),
              region,
              segment.runId,
              options.skipFinalSnapshot === true,
              childViews,
              childMoves,
              undecided
            )) {
              logger.info(line);
            }
          }
        }
        for (const reader of repoints.readers(failedReached, startView, segmentIds)) {
          logger.info(repointLabel(reader, reader.upstreams));
        }
        if (failedReached.size > 0 || repoints.selfMoved.size > 0) failedMoved = true;
        applyFailedPlanToPreview(failedPlan, planStateView, options.skipFinalSnapshot === true);
        if (writesUnknownIds(failedPlan)) wrote.value = true;
        failedPlanFails = failedPlan.some((item) =>
          plannedFailure(item, options.skipFinalSnapshot === true, item.op.attemptedProperties)
        );
      }
      for (const fop of failedOps.replay.filter((op) => !failedToReplay.includes(op))) {
        logger.info(
          `  - (left as-is) ${logicalIdShown(fop.logicalId)} (${resourceTypeShown(fop.resourceType)}) ` +
            (createRefusedForTakenName(fop)
              ? `— its CREATE FAILED mid-deploy: ${nameTakenCreateNote(fop)}`
              : `— its ${plainOrDescribed(fop.changeType, 'change type')} ` +
                (orphanLogicalIds.has(fop.logicalId)
                  ? `FAILED mid-deploy; left out by --orphan`
                  : `FAILED mid-deploy; pass --revert-failed to attempt reverting it`))
        );
      }
    }
    // Classified against the moved values the replay substitutes (replay-completed.ts).
    const plan = planRollback(
      completedOps.replay.map((op) => withRevisionReaderProperties(op, moves)),
      planStateView,
      orphanLogicalIds,
      replayMovesOf(moves)
    );
    const held = predictHolds({
      plan,
      view: planStateView,
      listed: listedRows,
      journalOps,
      // The run's delete-first guard reads every failed op, replayed or not.
      failedOps: segment.failedOperations ?? [],
      orphanLogicalIds,
      orphanedReaders,
      nested: false,
      wrote,
    });
    if ([...held.values()].includes('runtime')) {
      undecided = true;
      mainUndecided = true;
    }
    const reached = repoints.note(
      plan.map((item) => item.op),
      startView,
      keptOps(plan, held, tail, startView)
    );
    const readersAfter = readersByUpstream(plan, repoints.readers(reached, startView, segmentIds));
    // A move the plan cannot pin decides what every later op meets, here and in older segments
    // and their nested children: from it on, each shows its worst case (fail-closed).
    const movers = new Set([...[...reached.values()].flat(), ...repoints.selfMoved]);
    if (reached.size > 0 || failedMoved || movers.size > 0) undecided = true;
    // Within the segment too: what follows a row decided at run time meets what it leaves.
    let itemTail = tail || failedMoved;
    for (const item of plan) {
      const hold = held.get(item);
      const moved = rowRepoints(startView, item, readersAfter, repoints);
      const after = moved.map((r) => repointLabel(r, r.upstreams));
      if (itemTail) {
        logger.info(undecidedLabel(item.op));
        // A refusal the plan knows stays named: the worst case does not say the rollback stops.
        // What the plan knows of the row stays shown, bar a skip a move makes false.
        if (hold === 'in-use' || hold === 'held') logger.info(heldLabel(item, hold));
        else if (!relabels(item, moved)) {
          logger.info(holdLabel(actionLabel(item, options.skipFinalSnapshot === true), hold));
        }
      } else if (hold !== undefined && hold !== 'runtime' && hold !== 'kept-listed') {
        logger.info(heldLabel(item, hold));
        for (const line of after) logger.info(line);
        if (movers.has(item.op.logicalId)) itemTail = true;
        continue;
      } else if (!relabels(item, moved)) {
        logger.info(holdLabel(actionLabel(item, options.skipFinalSnapshot === true), hold));
      }
      for (const line of after) logger.info(line);
      const thisTail = itemTail;
      if (hold === 'runtime' || movers.has(item.op.logicalId)) itemTail = true;
      // Only a reverted row replays its child; any other leaves the child's journal as it is. A
      // moved row may revert after all, so its child's worst case shows.
      const movedRow = moved.some((r) => r.logicalId === item.op.logicalId);
      if (
        movedRow &&
        !thisTail &&
        item.action !== 'revert' &&
        revertedNestedRowIds([item.op]).length > 0
      ) {
        // Its child's worst case, previewed apart: the run may skip the row, so nothing the preview
        // reads or restores may bind the child's later segments.
        for (const line of await previewNestedChildRevert(
          setup.stateBackend,
          nestedChildStackName(stackName, item.op.logicalId),
          region,
          segment.runId,
          options.skipFinalSnapshot === true,
          new Map(),
          new Map(),
          true
        )) {
          logger.info(line);
        }
      } else if (
        (thisTail || item.action === 'revert') &&
        revertedNestedRowIds([item.op]).length > 0
      ) {
        for (const line of await previewNestedChildRevert(
          setup.stateBackend,
          nestedChildStackName(stackName, item.op.logicalId),
          region,
          segment.runId,
          options.skipFinalSnapshot === true,
          childViews,
          childMoves,
          undecided
        )) {
          logger.info(line);
        }
      }
    }
    applyPlanToPreview(
      plan.filter((item) => !keeps(held.get(item))),
      planStateView,
      options.skipFinalSnapshot === true
    );
    // A segment the run fails is never popped: what it leaves binds no older one.
    if (
      !failedPlanFails &&
      !plan.some(
        (item) =>
          held.get(item) === 'in-use' ||
          plannedFailure(item, options.skipFinalSnapshot === true, item.op.properties)
      )
    ) {
      markPlannedLeft(moves, plan, held, planStateView, segment);
    }
  }
}

/** An item the run counts as a failure, which keeps its segment journaled. */
function plannedFailure(
  item: RollbackPlanItem | FailedOpPlanItem,
  skipFinalSnapshot: boolean,
  properties: Record<string, unknown> | undefined
): boolean {
  return (
    item.action.startsWith('refuse-') ||
    ((item.action === 'delete-with-final-snapshot' ||
      item.action === 'delete-failed-create-with-final-snapshot') &&
      planItemWillBeRefused(
        item.op.resourceType,
        item.effectiveProvisionedBy,
        skipFinalSnapshot,
        properties
      ))
  );
}

/** The plan actions the run counts as a skip or a failure: the op leaves the record's copy. */
const NOT_UNDONE: ReadonlySet<string> = new Set([
  'unrecoverable-delete',
  'skip-mismatch',
  'skip-absent',
  'refuse-stale-update',
  'refuse-replacement-routing',
]);
/**
 * An op after a row the run decides at run time: what it meets depends on that row, so the plan
 * names the most it may do, never less.
 */
function undecidedLabel(op: CompletedOperation | FailedOperation): string {
  const head = `  - (decided at run time) ${safe(op.logicalId)} (${safe(op.resourceType)}) —`;
  // Any op may then meet a record an earlier row moved, and refuse (classify.ts `refuse-*`).
  const tail = 'or be REFUSED, which keeps the journal), depending on what an earlier row leaves';
  if (op.changeType === 'CREATE') {
    return `${head} may delete it (or orphan it, or keep it, ${tail}`;
  }
  if (isReplacementOp(op as CompletedOperation)) {
    return (
      `${head} may re-create or re-adopt its old resource and delete the new one, or the copy a ` +
      `failed re-create made is deleted (or keep or retain it, ${tail}`
    );
  }
  // replay-moved-id-cleanup.ts: a custom resource's revert may move its id and delete the old one.
  return isCustomResourceType(op.resourceType)
    ? `${head} may revert it and delete a physical id it moves off (or skip it, ${tail}`
    : `${head} may revert it (or skip it, ${tail}`;
}

/**
 * Each re-pointed reader is shown at its own row when the segment has one, else after the first
 * row that may move it, as the sweep runs.
 */
function readersByUpstream(
  plan: readonly RollbackPlanItem[],
  readers: readonly PlannedReader[]
): Map<RollbackPlanItem, PlannedReader[]> {
  const out = new Map<RollbackPlanItem, PlannedReader[]>();
  for (const reader of readers) {
    const after =
      plan.find((item) => item.op.logicalId === reader.logicalId) ??
      plan.find((item) => reader.upstreams.includes(item.op.logicalId)) ??
      plan[plan.length - 1];
    if (after === undefined) continue;
    out.set(after, [...(out.get(after) ?? []), reader]);
  }
  return out;
}

/** The re-points shown with a row: its own op's moved replay, and the readers swept after it. */
function rowRepoints(
  view: Record<string, ResourceState>,
  item: RollbackPlanItem,
  readersAfter: ReadonlyMap<RollbackPlanItem, PlannedReader[]>,
  repoints: PlannedRepoints
): PlannedReader[] {
  const own = repoints.reaches(item.op, view[item.op.logicalId]);
  return [...(own === undefined ? [] : [own]), ...(readersAfter.get(item) ?? [])];
}

/** A skip row whose own op a re-point reaches shows the re-point instead of the skip. */
function relabels(item: RollbackPlanItem, moved: readonly PlannedReader[]): boolean {
  return repointReplacesLabel(item.action) && moved.some((r) => r.logicalId === item.op.logicalId);
}

/**
 * Past a row decided at run time the plan's records are its guess, so the newer-reader check it
 * runs over them may pass where the run's refuses.
 */
const UNDECIDED_REFUSAL =
  '    May be REFUSED at run time: what an earlier row decided at run time leaves decides ' +
  "whether a newer segment's resource reads what this segment changes";

/** The newer-reader check a move may trip, which the plan cannot evaluate before the run moves. */
const MOVED_REFUSAL =
  '    May be REFUSED at run time: a resource this rollback may move is read here or by a newer ' +
  "segment's resource, so the check that no newer resource reads what this segment changes is " +
  'decided when the run meets it';

/**
 * The ops the plan's own verdict holds, outside a tail: they re-create nothing. A delete-first
 * reversal moves its readers onto the live copy all the same (replay-completed.ts `runOp`).
 */
function keptOps(
  plan: readonly RollbackPlanItem[],
  held: ReadonlyMap<RollbackPlanItem, PlannedHold>,
  tail: boolean,
  view: Record<string, ResourceState>
): Set<CompletedOperation> {
  const out = new Set<CompletedOperation>();
  if (tail) return out;
  for (const item of plan) {
    const hold = held.get(item);
    // Its move is old id to the live copy's, none when the two ids are one (#5096).
    const moves =
      item.op.oldDeletedBeforeCreate === true &&
      view[item.op.logicalId]?.physicalId !== item.op.previousState?.physicalId;
    if (keeps(hold) && !moves) out.add(item.op);
  }
  return out;
}

/** A hold that leaves the record on the deploy's copy. */
function keeps(hold: PlannedHold | undefined): boolean {
  return hold === 'held' || hold === 'in-use';
}

function heldLabel(item: RollbackPlanItem, hold: 'held' | 'in-use'): string {
  const head = `${safe(item.op.logicalId)} (${safe(item.op.resourceType)})`;
  return hold === 'held'
    ? `  - keep     ${head} — a resource the rollback keeps still uses it, so it is left as ` +
        `the deploy made it (REFUSED instead if a resource reading it is not deleted first)`
    : `  - (REFUSED) ${head} — a resource the rollback keeps still uses its new copy: the ` +
        `rollback stops here and keeps the journal`;
}

/** The run's own verdict on a row's readers, written into its plan line. */
function holdLabel(label: string, hold: PlannedHold | undefined): string {
  if (hold === 'kept-listed') {
    return label.replace(/delete new/, 'keep new listed for the next deploy, which still reads it');
  }
  if (hold === 'runtime') {
    // replay-orphan-delete.ts: a reader that did not revert refuses a created resource's delete.
    return label
      .replace(/^ {2}- /, '  - (decided at run time; if not kept) ')
      .replace(
        /^( {2}- \(decided at run time; if not kept\) delete .*)$/,
        '$1 (REFUSED instead if a resource reading it did not revert)'
      );
  }
  return label;
}

/** As the run's pop: what this segment leaves in the record is no older op's copy (#9446). */
function markPlannedLeft(
  moves: RevisionMoves,
  plan: readonly RollbackPlanItem[],
  held: ReadonlyMap<RollbackPlanItem, PlannedHold>,
  view: Record<string, ResourceState>,
  segment: Parameters<typeof takeLeftCopies>[1]
): void {
  const notUndone = new Set(
    plan
      .filter((item) => keeps(held.get(item)) || NOT_UNDONE.has(item.action))
      .map((item) => item.op)
  );
  noteLeftCopies(
    moves,
    leftNewCopies(
      plan.map((item) => item.op),
      view,
      (op) => notUndone.has(op as RollbackPlanItem['op'])
    )
  );
  // Binds the older segments as the pop's carry does; a failed op not replayed leaves its copy.
  takeLeftCopies(moves, segment, view);
}

/** The children whose plan met a row decided at run time. */
const CHILD_UNDECIDED = new WeakSet<RevisionMoves>();
/** By child, the re-points its revert may send, carried across parent segments as its moves are. */
const CHILD_REPOINTS = new WeakMap<RevisionMoves, PlannedRepoints>();
/** By child, whether its revert has written yet (preview-holds.ts `wrote`). */
const CHILD_WROTE = new WeakMap<RevisionMoves, { value: boolean }>();

/** By child, the listed copies as its revert grows them across parent segments. */
const CHILD_LISTED = new WeakMap<RevisionMoves, SupersededResourceRecord[]>();

function childListed(
  rows: readonly SupersededResourceRecord[] | undefined,
  moves: RevisionMoves,
  records: Record<string, ResourceState>
): SupersededResourceRecord[] {
  let listed = CHILD_LISTED.get(moves);
  if (listed === undefined) CHILD_LISTED.set(moves, (listed = rowsAtStart(rows, records)));
  return listed;
}

function rowsAtStart(
  rows: readonly SupersededResourceRecord[] | undefined,
  records: Record<string, ResourceState>
): SupersededResourceRecord[] {
  const host = { supersededResources: [...(rows ?? [])] };
  dropHeldSuperseded(host, records);
  return supersededResourcesOf(host);
}

/** By child, the segments this preview already planned (by timestamp). */
const PLANNED = new WeakMap<RevisionMoves, Set<number>>();

function plannedSegments(moves: RevisionMoves): Set<number> {
  let planned = PLANNED.get(moves);
  if (planned === undefined) {
    planned = new Set();
    PLANNED.set(moves, planned);
  }
  return planned;
}

export async function previewNestedChildRevert(
  backend: Pick<S3StateBackend, 'getState' | 'loadRollbackJournal'>,
  childStackName: string,
  region: string,
  runId: string | undefined,
  skipFinalSnapshot: boolean,
  /** Each child's previewed records and moves, carried across parent segments as its revert does. */
  childViews: Map<string, Record<string, ResourceState>> = new Map(),
  childMoves: Map<string, RevisionMoves> = new Map(),
  /** A newer row of the plan is decided at run time: no refusal hides what follows. */
  parentUndecided = false
): Promise<string[]> {
  const plain = isPasteableIdent(childStackName);
  const shown = plain
    ? `nested stack ${childStackName}`
    : 'a nested stack whose name is not a plain identifier';
  const withPointer = (lines: string[]): string[] =>
    plain ? lines : [...lines, `        ${nestedNameDescribedNote()}`];
  if (runId === undefined) {
    return withPointer([
      `      (${shown}: this segment carries no deploy run id — its revert will FAIL ` +
        `and the segment is kept)`,
    ]);
  }
  const childStateRead = backend.getState(childStackName, region, { readOnly: true });
  try {
    const [childState, journal] = await Promise.all([
      childStateRead,
      backend.loadRollbackJournal(childStackName, region),
    ]);
    const segments = (journal?.segments ?? []).filter((s) => s.runId === runId);
    if (!childState || segments.length === 0) {
      return withPointer([
        `      (${shown}: no journal record for this run — its revert will FAIL ` +
          `and the segment is kept)`,
      ]);
    }
    // The run shares the child's moves and evidence across parent segments (#9435).
    const view: Record<string, ResourceState> = childViews.get(childStackName) ?? {
      ...childState.state.resources,
    };
    childViews.set(childStackName, view);
    const lines = [`      ${shown} replays its own journal:`];
    const failed = nestedChildFailedOps(segments, childState.state.resources);
    const revisionMoves: RevisionMoves = childMoves.get(childStackName) ?? new Map();
    childMoves.set(childStackName, revisionMoves);
    let repoints = CHILD_REPOINTS.get(revisionMoves);
    if (repoints === undefined) {
      repoints = new PlannedRepoints(journal?.segments ?? [], revisionMoves);
      CHILD_REPOINTS.set(revisionMoves, repoints);
    }
    // As the revert does: a newer parent run's child segment it does not replay still binds.
    const planned = plannedSegments(revisionMoves);
    loadNewerSegmentMoves(revisionMoves, journal?.segments ?? [], segments, view, (segment) =>
      planned.has(segment.timestamp)
    );
    for (const segment of segments) planned.add(segment.timestamp);
    for (let s = segments.length - 1; s >= 0; s--) {
      loadSegmentMoves(revisionMoves, segments[s]!);
      repoints.nextSegment();
      const startView = { ...view };
      const childOps = splitImportedOps(segments[s]!.operations, segments[s]!);
      // As the run's pending set: a failed or displaced op's resource is swept like any reader.
      const segmentIds = new Set(childOps.replay.map((op) => op.logicalId));
      for (const op of childOps.imported) lines.push(`    ${importedOpLabel(op)}`);
      for (const op of childOps.displaced) lines.push(`    ${displacedOpLabel(op, segments[s]!)}`);
      const newerIds = newerJournalIds(journal?.segments ?? [], segments[s]!);
      const newerHit = newerReaderHit({
        operations: childOps.replay,
        failedOperations: failed.replay.get(segments[s]!) ?? [],
        stateResources: view,
        newerIds,
        orphanLogicalIds: new Set(),
        moves: revisionMoves,
      });
      let undecided = parentUndecided || CHILD_UNDECIDED.has(revisionMoves);
      const moveDecides = repoints.mayDecideNewerCheck(newerIds, [
        ...segments[s]!.operations,
        ...(segments[s]!.failedOperations ?? []),
      ]);
      if (newerHit !== undefined) {
        const refusal = newerReaderRefusal(newerHit, childStackName, true).message;
        if (!undecided && !moveDecides) {
          lines.push(safeMsg`    REFUSED: ${asIsMessage(refusal)}`);
          break;
        }
        lines.push(safeMsg`    May be REFUSED at run time: ${asIsMessage(refusal)}`);
      } else if (moveDecides) lines.push(MOVED_REFUSAL);
      else if (undecided && newerIds.size > 0) lines.push(UNDECIDED_REFUSAL);
      if (moveDecides && !undecided) {
        undecided = true;
        CHILD_UNDECIDED.add(revisionMoves);
      }
      const failedPlan = planFailedOps(failed.replay.get(segments[s]!) ?? [], view, revisionMoves);
      const failedReached = repoints.note(
        failedPlan.map((item) => item.op),
        view,
        new Set(),
        true
      );
      for (const item of failedPlan) {
        const reader = repoints.reaches(item.op, startView[item.op.logicalId]);
        if (undecided || reader === undefined || !repointReplacesLabel(item.action)) {
          if (undecided) lines.push(`    ${undecidedLabel(item.op)}`);
          if (reader === undefined || !repointReplacesLabel(item.action)) {
            lines.push(`    ${failedActionLabel(item, skipFinalSnapshot, failedPlan)}`);
          }
        }
        if (reader !== undefined) lines.push(`    ${repointLabel(reader, reader.upstreams)}`);
        if (
          (!undecided && item.action.startsWith('skip-')) ||
          revertedNestedRowIds([item.op]).length === 0
        ) {
          continue;
        }
        const below = nestedChildStackName(childStackName, item.op.logicalId);
        lines.push(
          ...(
            await previewNestedChildRevert(
              backend,
              below,
              region,
              runId,
              skipFinalSnapshot,
              childViews,
              childMoves,
              undecided
            )
          ).map((line) => `    ${line}`)
        );
      }
      for (const reader of repoints.readers(failedReached, startView, segmentIds)) {
        lines.push(`    ${repointLabel(reader, reader.upstreams)}`);
      }
      applyFailedPlanToPreview(failedPlan, view, skipFinalSnapshot);
      const childWrote = CHILD_WROTE.get(revisionMoves) ?? { value: false };
      CHILD_WROTE.set(revisionMoves, childWrote);
      if (writesUnknownIds(failedPlan)) childWrote.value = true;
      const childPlan = planRollback(
        childOps.replay.map((op) => withRevisionReaderProperties(op, revisionMoves)),
        view,
        new Set<string>(),
        replayMovesOf(revisionMoves),
        { outputsPublished: true }
      );
      const held = predictHolds({
        plan: childPlan,
        view,
        listed: childListed(
          childState.state.supersededResources,
          revisionMoves,
          childState.state.resources
        ),
        journalOps: segments.flatMap((segment) => segment.operations),
        failedOps: segments[s]!.failedOperations ?? [],
        orphanLogicalIds: new Set(),
        nested: true,
        wrote: childWrote,
      });
      if ([...held.values()].includes('runtime')) CHILD_UNDECIDED.add(revisionMoves);
      const reached = repoints.note(
        childPlan.map((item) => item.op),
        startView,
        keptOps(childPlan, held, undecided, startView)
      );
      const readersAfter = readersByUpstream(
        childPlan,
        repoints.readers(reached, startView, segmentIds)
      );
      // As the top-level plan: from a move the plan cannot pin, every later op shows its worst case.
      const movers = new Set([...[...reached.values()].flat(), ...repoints.selfMoved]);
      if (reached.size > 0 || failedReached.size > 0 || movers.size > 0) {
        CHILD_UNDECIDED.add(revisionMoves);
      }
      let itemTail = undecided || failedReached.size > 0 || repoints.selfMoved.size > 0;
      // Only a runtime row makes a hold uncertain: a move's tail keeps a held row held.
      let runtimeTail = undecided;
      for (const item of childPlan) {
        const hold = held.get(item);
        const thisTail = itemTail;
        const thisRuntimeTail = runtimeTail;
        if (hold === 'runtime') runtimeTail = true;
        if (hold === 'runtime' || movers.has(item.op.logicalId)) itemTail = true;
        const moved = rowRepoints(startView, item, readersAfter, repoints);
        if (thisTail || keeps(hold) || !relabels(item, moved)) {
          lines.push(
            `    ${
              thisTail
                ? undecidedLabel(item.op)
                : hold !== undefined && keeps(hold)
                  ? heldLabel(item, hold as 'held' | 'in-use')
                  : holdLabel(actionLabel(item, skipFinalSnapshot, true), hold)
            }`
          );
        }
        if (thisTail && !relabels(item, moved)) {
          lines.push(
            `    ${
              hold === 'in-use' || hold === 'held'
                ? heldLabel(item, hold)
                : holdLabel(actionLabel(item, skipFinalSnapshot, true), hold)
            }`
          );
        }
        for (const r of moved) lines.push(`    ${repointLabel(r, r.upstreams)}`);
        // A reverted row replays its own child, as the top-level plan shows.
        const kept = !thisRuntimeTail && keeps(hold);
        const movedRow = moved.some((r) => r.logicalId === item.op.logicalId);
        if (
          movedRow &&
          !kept &&
          !thisTail &&
          item.action !== 'revert' &&
          revertedNestedRowIds([item.op]).length > 0
        ) {
          lines.push(
            ...(
              await previewNestedChildRevert(
                backend,
                nestedChildStackName(childStackName, item.op.logicalId),
                region,
                runId,
                skipFinalSnapshot,
                new Map(),
                new Map(),
                true
              )
            ).map((line) => `    ${line}`)
          );
        } else if (
          !kept &&
          (thisTail || item.action === 'revert') &&
          revertedNestedRowIds([item.op]).length > 0
        ) {
          lines.push(
            ...(
              await previewNestedChildRevert(
                backend,
                nestedChildStackName(childStackName, item.op.logicalId),
                region,
                runId,
                skipFinalSnapshot,
                childViews,
                childMoves,
                undecided || itemTail
              )
            ).map((line) => `    ${line}`)
          );
        }
      }
      applyPlanToPreview(
        childPlan.filter((item) => !keeps(held.get(item))),
        view,
        skipFinalSnapshot
      );
      const fails =
        failedPlan.some((item) =>
          plannedFailure(item, skipFinalSnapshot, item.op.attemptedProperties)
        ) ||
        childPlan.some(
          (item) =>
            held.get(item) === 'in-use' ||
            plannedFailure(item, skipFinalSnapshot, item.op.properties)
        );
      if (!fails) markPlannedLeft(revisionMoves, childPlan, held, view, segments[s]!);
    }
    for (const op of failed.left)
      lines.push(`      - ${childFailedOpLeftWarning(op, childStackName)}`);
    if (lines.length === 1) lines.push('        (nothing to undo)');
    return withPointer(lines);
  } catch (error) {
    const childState = await childStateRead.then(
      (read) => read?.state,
      () => STATE_NOT_READ
    );
    return withPointer([
      `      (${shown}: could not preview its revert: ` +
        `${malformedJournalText(error, childState, backendErrorText(error, childStackName, region))})`,
    ]);
  }
}

/**
 * Must use the same predicate and route as snapshotNote, or the plan label and previewed state
 * disagree.
 */
export function planItemWillBeRefused(
  resourceType: string,
  effectiveProvisionedBy: 'sdk' | 'cc-api' | undefined,
  skipFinalSnapshot: boolean,
  properties?: Record<string, unknown>
): boolean {
  return plannedFinalSnapshotRefused(
    resourceType,
    effectiveProvisionedBy,
    skipFinalSnapshot,
    properties
  );
}

export function applyPlanToPreview(
  plan: RollbackPlanItem[],
  previewState: Record<string, ResourceState>,
  skipFinalSnapshot: boolean
): void {
  for (const item of plan) {
    const { op, action } = item;
    switch (action) {
      case 'delete-with-final-snapshot':
        // A refused Snapshot delete must keep the record: older segments' items are classified and
        // routed against it.
        if (
          planItemWillBeRefused(
            op.resourceType,
            item.effectiveProvisionedBy,
            skipFinalSnapshot,
            op.properties
          )
        ) {
          break;
        }
        if (op.changeType === 'CREATE') delete previewState[op.logicalId];
        break;
      case 'delete':
      case 'orphan-retain':
      case 'orphan-flag':
        if (op.changeType === 'CREATE') delete previewState[op.logicalId];
        break;
      case 'revert':
      case 'reverse-replacement':
      case 'reverse-replacement-readopt':
        if (op.previousState) previewState[op.logicalId] = op.previousState;
        break;
      case 'restore-policies': {
        const current = previewState[op.logicalId];
        if (op.previousState && current) {
          previewState[op.logicalId] = withPreviousPolicies(current, op.previousState);
        }
        break;
      }
      default:
        break;
    }
  }
}

export function applyFailedPlanToPreview(
  plan: FailedOpPlanItem[],
  previewState: Record<string, ResourceState>,
  skipFinalSnapshot: boolean
): void {
  for (const item of plan) {
    const { op, action } = item;
    switch (action) {
      case 'delete-failed-create-with-final-snapshot':
        if (
          planItemWillBeRefused(
            op.resourceType,
            item.effectiveProvisionedBy,
            skipFinalSnapshot,
            op.attemptedProperties
          )
        ) {
          break;
        }
        if (!recordUnderIdIsNotOwn(op, previewState)) delete previewState[op.logicalId];
        break;
      case 'delete-failed-create':
      // A replacement orphan must not drop the record under its id: that is the replaced resource.
      case 'orphan-failed-create-retain':
        if (!recordUnderIdIsNotOwn(op, previewState)) delete previewState[op.logicalId];
        break;
      case 'revert-failed-update':
        if (op.previousState) previewState[op.logicalId] = op.previousState;
        break;
      default:
        break;
    }
  }
}
