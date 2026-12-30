import { newerIdsLeftBy, newerIdsOf, NOTHING_NEWER } from '../../../state/newer-ids.js';
import { restoredByReplay } from '../../../deployment/rollback-executor/restored-records.js';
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
import { orphanReaders } from '../../../deployment/rollback-executor/plan.js';
import { isCustomResourceType } from '../../../deployment/export-change-guard.js';
import {
  dropHeldSuperseded,
  supersededResourcesOf,
} from '../../../deployment/superseded-resources.js';
import {
  PlannedRepoints,
  predictHolds,
  repointReplacesLabel,
  writesUnknownIds,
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
import type {
  RollbackJournal,
  RollbackJournalSegment,
  RestoredRecords,
} from '../../../types/rollback-journal.js';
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
import { splitDeferredReaders } from './deferred-readers.js';
import { PlannedGate, childNotPreviewed } from './preview-left-live.js';
import {
  childDoubts,
  heldLabel,
  holdLabel,
  keeps,
  keptOps,
  markPlannedLeft,
  MOVED_REFUSAL,
  readersByUpstream,
  relabels,
  rowRepoints,
  UNDECIDED_REFUSAL,
  undecidedLabel,
} from './preview-repoints.js';
import {
  newerReaderHit,
  newerReaderRefusal,
} from '../../../deployment/rollback-executor/newer-readers-preflight.js';
import {
  revertMayMoveRevision,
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
  let popped = NOTHING_NEWER;
  const orphanedReaders = orphanReaders(journal.segments, planStateView, orphanLogicalIds);
  const journalOps = journal.segments.flatMap((segment) => segment.operations);
  // The run's listed copies, which a reversal that keeps its new copy adds to.
  // As `recordsToReplay` before the run's first step: a copy a record holds is no longer listed.
  const listedRows = rowsAtStart(ctx.listedCopies, planStateView);
  const gate = new PlannedGate();
  gate.startWith(listedRows);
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
    // Main's tail: only where it reads a nested child does the plan read one.
    const mainTail = mainUndecided;
    logger.info(
      `\n  Segment ${s + 1}/${journal.segments.length} (${safe(segment.reason)}${segment.runId ? `, run ${safe(segment.runId)}` : ''}):`
    );
    const failedOps = splitImportedOps(segment.failedOperations ?? [], segment);
    const completedOps = splitImportedOps(segment.operations, segment, orphanLogicalIds);
    loadSegmentMoves(moves, segment);
    repoints.nextSegment();
    gate.noteSegment(segment);
    const startView = { ...planStateView };
    // As the run's pending set: only a completed op replays its moved record itself. A failed,
    // left or displaced op's resource is swept like any other reader.
    const segmentIds = new Set(completedOps.replay.map((op) => op.logicalId));
    const failedToReplay = failedOpsToReplay(
      failedOps.replay,
      options.revertFailed === true,
      orphanLogicalIds
    );
    const newerIds = newerIdsOf(segment, popped, planStateView);
    const unsure = proofsInDoubt(
      { ...popped.restored, ...segment.restoredRecords },
      journal.segments.slice(s + 1),
      planStateView
    );
    const hitBy = (ids: ReadonlySet<string>) =>
      newerReaderHit({
        operations: completedOps.replay,
        failedOperations: failedToReplay,
        stateResources: planStateView,
        newerIds: ids,
        orphanLogicalIds,
        moves,
        orphanedReaders,
      });
    // Only the message and this check take the ones in doubt: an older segment decides them anew.
    const sureHit = hitBy(newerIds);
    // The run strips a failed op its revert lands before the pop, so what it wrote may be newer.
    const newerHit = sureHit ?? hitBy(new Set([...newerIds, ...unsure, ...popped.failed]));
    // A move may change what this segment's ops or a newer segment's resources read, and rewrite a
    // record a proof names, so the check's verdict is the run's: show it as possible, and from here
    // every op's worst case.
    const moveDecides = repoints.mayDecideNewerCheck(
      new Set([
        ...newerIds,
        ...Object.keys(popped.restored),
        ...(segment.supersededLogicalIds ?? []),
      ]),
      [...segment.operations, ...(segment.failedOperations ?? [])]
    );
    const mainStops =
      sureHit !== undefined &&
      !mainUndecided &&
      !mayYetSettle(planStateView, sureHit.reader, options.revertFailed ? popped.failed : []);
    if (newerHit !== undefined) {
      const refusal = newerReaderRefusal(
        newerHit,
        stackName,
        isNestedRecordName(stackName)
      ).message;
      if (!undecided && !moveDecides && mainStops) {
        logger.info(safeMsg`    REFUSED: ${asIsMessage(refusal)}`);
        break;
      }
      // What a newer segment's undecided row leaves decides whether this one runs: show its ops.
      logger.info(safeMsg`    May be REFUSED at run time: ${asIsMessage(refusal)}`);
    } else if (moveDecides) logger.info(MOVED_REFUSAL);
    else if (undecided && newerIds.size > 0) logger.info(UNDECIDED_REFUSAL);
    // Main stops at a refusal it does not hold as undecided, so it never asks AWS about this or an
    // older segment's ops; past any other check main asks, and the run reuses what it leaves.
    if (mainStops) guessed = true;
    if (moveDecides && !undecided) {
      undecided = true;
      tail = true;
    }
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
        // The run replays these after the completed pass, whose rows may seed the registry first.
        const { deferred, late } = splitDeferredReaders(
          failedToReplay,
          planStateView,
          completedOps.replay
        );
        const afterCompleted = new Set([...deferred, ...late].map((op) => op.logicalId));
        const failedHeld = gate.held(
          failedPlan,
          () => false,
          (item) =>
            afterCompleted.has(item.op.logicalId) &&
            completedOps.replay.some((op) => op.logicalId !== item.op.logicalId)
        );
        for (const item of failedPlan) {
          const reader = repoints.reaches(item.op, startView[item.op.logicalId]);
          if (tail || failedHeld.has(item)) {
            logger.info(undecidedLabel(item.op));
            // What the plan knows of the row stays shown, bar a skip a move makes false.
            if (reader === undefined || !repointReplacesLabel(item.action)) {
              logger.info(failedActionLabel(item, options.skipFinalSnapshot === true, failedPlan));
            }
          } else if (reader === undefined || !repointReplacesLabel(item.action)) {
            logger.info(failedActionLabel(item, options.skipFinalSnapshot === true, failedPlan));
          }
          if (reader !== undefined) logger.info(repointLabel(reader, reader.upstreams));
          if (revertedNestedRowIds([item.op]).length === 0) continue;
          if (guessed || (!mainTail && item.action.startsWith('skip-'))) {
            if (tail || failedHeld.has(item))
              logger.info(
                childNotPreviewed('      ', nestedChildStackName(stackName, item.op.logicalId))
              );
          } else {
            for (const line of await previewNestedChildRevert(
              setup.stateBackend,
              nestedChildStackName(stackName, item.op.logicalId),
              region,
              segment.runId,
              options.skipFinalSnapshot === true,
              childViews,
              childMoves,
              undecided,
              mainTail
            )) {
              logger.info(line);
            }
          }
        }
        for (const reader of repoints.readers(failedReached, startView, segmentIds)) {
          logger.info(repointLabel(reader, reader.upstreams));
        }
        if (failedReached.size > 0 || repoints.selfMoved.size > 0 || failedHeld.size > 0) {
          failedMoved = true;
        }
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
    gate.noteCompleted(planStateView, completedOps.replay, segment.failedOperations);
    const held = predictHolds({
      plan,
      view: planStateView,
      listed: listedRows,
      journalOps,
      // The run's delete-first guard reads every failed op, replayed or not.
      failedOps: segment.failedOperations ?? [],
      revertFailed: options.revertFailed === true,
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
    const gateHeld = gate.held(
      plan,
      (item) => keeps(held.get(item)) || held.get(item) === 'kept-listed'
    );
    if (reached.size > 0 || failedMoved || movers.size > 0 || gateHeld.size > 0) undecided = true;
    // Within the segment too: what follows a row decided at run time meets what it leaves.
    let itemTail = tail || failedMoved;
    let mainItemTail = mainTail;
    for (const item of plan) {
      const hold = held.get(item);
      const mainThisTail = mainItemTail;
      if (hold === 'runtime') mainItemTail = true;
      // As main's plan: a held row it shows outside its tail replays no child.
      const mainReads =
        !guessed &&
        (mainThisTail ||
          (item.action === 'revert' &&
            (hold === undefined || hold === 'runtime' || hold === 'kept-listed')));
      const moved = rowRepoints(startView, item, readersAfter, repoints);
      const after = moved.map((r) => repointLabel(r, r.upstreams));
      if (itemTail || gateHeld.has(item)) {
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
      if (hold === 'runtime' || movers.has(item.op.logicalId) || gateHeld.has(item))
        itemTail = true;
      // Only a reverted row replays its child; any other leaves the child's journal as it is. A
      // moved row may revert after all: its child is the run's to decide.
      const movedRow = moved.some((r) => r.logicalId === item.op.logicalId);
      if (revertedNestedRowIds([item.op]).length === 0) continue;
      if (!mainReads) {
        if (thisTail || movedRow || gateHeld.has(item))
          logger.info(
            childNotPreviewed('      ', nestedChildStackName(stackName, item.op.logicalId))
          );
        continue;
      }
      for (const line of await previewNestedChildRevert(
        setup.stateBackend,
        nestedChildStackName(stackName, item.op.logicalId),
        region,
        segment.runId,
        options.skipFinalSnapshot === true,
        childViews,
        childMoves,
        undecided,
        mainUndecided
      )) {
        logger.info(line);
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
    // What a row the run decides leaves is not known here. Main's own verdict: a move only adds lines.
    const restored = mainUndecided ? {} : restoredByReplay(segment, planStateView);
    popped = newerIdsLeftBy(segment, newerIds, popped, restored);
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

/** The children whose plan met a row decided at run time. */
const CHILD_UNDECIDED = new WeakSet<RevisionMoves>();
/** By child, the re-points its revert may send, carried across parent segments as its moves are. */
const CHILD_REPOINTS = new WeakMap<RevisionMoves, PlannedRepoints>();
/** By child, whether its run's delete registry may hold a delete, carried across parent segments. */
const CHILD_GATE = new WeakMap<RevisionMoves, PlannedGate>();
/** The children whose plan met a row main's plan decides at run time. */
const CHILD_MAIN_UNDECIDED = new WeakSet<RevisionMoves>();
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

/** The run's revert may settle what the plan still shows as unsettled, and then prove it. */
const mayYetSettle = (
  view: Readonly<Record<string, ResourceState>>,
  id: string,
  /** The failed updates the run reverts first, which then void no proof. */
  reverted: Iterable<string>
): boolean =>
  [...reverted].includes(id) ||
  (Object.hasOwn(view, id) && (view[id]!.unsettledProperties ?? []).length > 0);

/**
 * The proven ids whose record the run may write again: a planned segment moves one it depends on to
 * another copy or revision, or its own handler may answer another id. Known only once that ran.
 */
function proofsInDoubt(
  proofs: RestoredRecords,
  planned: readonly RollbackJournalSegment[],
  view: Readonly<Record<string, ResourceState>>
): ReadonlySet<string> {
  const reverted = planned
    .flatMap((segment) => segment.operations)
    .filter((op) => op.previousState);
  const handled = new Set(
    reverted.filter((op) => isCustomResourceType(op.resourceType)).map((op) => op.logicalId)
  );
  const moved = new Set([
    ...handled,
    ...reverted
      .filter((op) => op.previousState!.physicalId !== op.physicalId || revertMayMoveRevision(op))
      .map((op) => op.logicalId),
    ...planned
      .flatMap((segment) => segment.failedOperations ?? [])
      .filter((op) => op.replacementAttempt !== undefined)
      .map((op) => op.logicalId),
  ]);
  return new Set(
    Object.keys(proofs).filter(
      (id) =>
        handled.has(id) ||
        (Object.hasOwn(view, id) ? (view[id]!.dependencies ?? []) : []).some((on) => moved.has(on))
    )
  );
}

/** By child, what each segment this preview already planned (by timestamp) puts back. */
const PLANNED = new WeakMap<RevisionMoves, Map<number, RestoredRecords>>();

function plannedSegments(moves: RevisionMoves): Map<number, RestoredRecords> {
  let planned = PLANNED.get(moves);
  if (planned === undefined) {
    planned = new Map();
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
  parentUndecided = false,
  /** Main's `parentUndecided`: only where main's plan reads a grandchild does this one. */
  mainParentUndecided = parentUndecided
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
    for (const segment of segments) planned.set(segment.timestamp, {});
    let childGate = CHILD_GATE.get(revisionMoves);
    if (childGate === undefined) {
      CHILD_GATE.set(revisionMoves, (childGate = new PlannedGate()));
      childGate.startChild(journal?.segments ?? []);
      childGate.startWith(childState.state.supersededResources ?? []);
    }
    // Past where main's plan stops, it reads no grandchild.
    let mainStopped = false;
    for (let s = segments.length - 1; s >= 0; s--) {
      loadSegmentMoves(revisionMoves, segments[s]!);
      repoints.nextSegment();
      const startView = { ...view };
      const childOps = splitImportedOps(segments[s]!.operations, segments[s]!);
      // As the run's pending set: a failed or displaced op's resource is swept like any reader.
      const segmentIds = new Set(childOps.replay.map((op) => op.logicalId));
      for (const op of childOps.imported) lines.push(`    ${importedOpLabel(op)}`);
      for (const op of childOps.displaced) lines.push(`    ${displacedOpLabel(op, segments[s]!)}`);
      const newer = (journal?.segments ?? []).filter(
        (segment, at, all) => at > all.indexOf(segments[s]!) && planned.has(segment.timestamp)
      );
      const unsure = proofsInDoubt(
        Object.assign(
          {},
          segments[s]!.restoredRecords,
          ...newer.flatMap((n) => [n.restoredRecords, planned.get(n.timestamp)])
        ),
        newer,
        view
      );
      const hitBy = (ids: ReadonlySet<string>) =>
        newerReaderHit({
          operations: childOps.replay,
          failedOperations: failed.replay.get(segments[s]!) ?? [],
          stateResources: view,
          newerIds: ids,
          orphanLogicalIds: new Set(),
          moves: revisionMoves,
        });
      const newerIds = newerJournalIds(journal?.segments ?? [], segments[s]!, view, (newer) =>
        planned.get(newer.timestamp)
      );
      const sureHit = hitBy(newerIds);
      const doubted = childDoubts(journal?.segments ?? [], segments[s]!, planned);
      const newerHit = sureHit ?? hitBy(new Set([...newerIds, ...unsure, ...doubted]));
      let undecided = parentUndecided || CHILD_UNDECIDED.has(revisionMoves);
      const mainU = mainParentUndecided || CHILD_MAIN_UNDECIDED.has(revisionMoves);
      const revertedNow = (journal?.segments ?? [])
        .filter((segment) => planned.has(segment.timestamp))
        .flatMap((segment) => (segment.failedOperations ?? []).map((op) => op.logicalId));
      // A move may rewrite a record a newer proof names: every id a newer segment wrote counts.
      const wroteNewer = (journal?.segments ?? [])
        .slice((journal?.segments ?? []).indexOf(segments[s]!) + 1)
        .flatMap((n) => [...n.operations, ...(n.failedOperations ?? [])].map((op) => op.logicalId));
      const moveDecides = repoints.mayDecideNewerCheck(
        new Set([...newerIds, ...wroteNewer, ...(segments[s]!.supersededLogicalIds ?? [])]),
        [...segments[s]!.operations, ...(segments[s]!.failedOperations ?? [])]
      );
      if (newerHit !== undefined) {
        const refusal = newerReaderRefusal(newerHit, childStackName, true).message;
        if (
          !undecided &&
          !moveDecides &&
          sureHit !== undefined &&
          !mayYetSettle(view, newerHit.reader, revertedNow)
        ) {
          lines.push(safeMsg`    REFUSED: ${asIsMessage(refusal)}`);
          break;
        }
        if (!mainU && sureHit !== undefined && !mayYetSettle(view, sureHit.reader, revertedNow)) {
          mainStopped = true;
        }
        lines.push(safeMsg`    May be REFUSED at run time: ${asIsMessage(refusal)}`);
      } else if (moveDecides) lines.push(MOVED_REFUSAL);
      else if (undecided && newerIds.size > 0) lines.push(UNDECIDED_REFUSAL);
      if (moveDecides && !undecided) {
        undecided = true;
        CHILD_UNDECIDED.add(revisionMoves);
      }
      childGate.noteSegment(segments[s]!);
      const failedPlan = planFailedOps(failed.replay.get(segments[s]!) ?? [], view, revisionMoves);
      const failedReached = repoints.note(
        failedPlan.map((item) => item.op),
        view,
        new Set(),
        true
      );
      const failedHeld = childGate.held(failedPlan);
      if (failedHeld.size > 0) CHILD_UNDECIDED.add(revisionMoves);
      for (const item of failedPlan) {
        const reader = repoints.reaches(item.op, startView[item.op.logicalId]);
        const rowTail = undecided || failedHeld.has(item);
        if (rowTail || reader === undefined || !repointReplacesLabel(item.action)) {
          if (rowTail) lines.push(`    ${undecidedLabel(item.op)}`);
          if (reader === undefined || !repointReplacesLabel(item.action)) {
            lines.push(`    ${failedActionLabel(item, skipFinalSnapshot, failedPlan)}`);
          }
        }
        if (reader !== undefined) lines.push(`    ${repointLabel(reader, reader.upstreams)}`);
        if (revertedNestedRowIds([item.op]).length === 0) continue;
        if (mainStopped || (!mainU && item.action.startsWith('skip-'))) {
          if (rowTail)
            lines.push(
              childNotPreviewed('        ', nestedChildStackName(childStackName, item.op.logicalId))
            );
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
              undecided,
              mainU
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
      childGate.noteCompleted(view, childOps.replay, segments[s]!.failedOperations);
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
        // A child's revert replays its failed ops whatever the flags.
        revertFailed: true,
        orphanLogicalIds: new Set(),
        nested: true,
        wrote: childWrote,
      });
      if ([...held.values()].includes('runtime')) {
        CHILD_UNDECIDED.add(revisionMoves);
        CHILD_MAIN_UNDECIDED.add(revisionMoves);
      }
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
      const gateHeld = childGate.held(
        childPlan,
        (item) => keeps(held.get(item)) || held.get(item) === 'kept-listed'
      );
      if (
        reached.size > 0 ||
        failedReached.size > 0 ||
        failedHeld.size > 0 ||
        movers.size > 0 ||
        gateHeld.size > 0
      ) {
        CHILD_UNDECIDED.add(revisionMoves);
      }
      let itemTail =
        undecided || failedReached.size > 0 || failedHeld.size > 0 || repoints.selfMoved.size > 0;
      // Only a runtime row makes a hold uncertain: a move's tail keeps a held row held.
      let runtimeTail = undecided;
      let mainItemTail = mainU;
      for (const item of childPlan) {
        const hold = held.get(item);
        const mainThisTail = mainItemTail;
        if (hold === 'runtime') mainItemTail = true;
        const thisTail = itemTail || gateHeld.has(item);
        const thisRuntimeTail = runtimeTail;
        if (hold === 'runtime') runtimeTail = true;
        if (hold === 'runtime' || movers.has(item.op.logicalId) || gateHeld.has(item)) {
          itemTail = true;
        }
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
        const movedRow = moved.some((r) => r.logicalId === item.op.logicalId);
        if (revertedNestedRowIds([item.op]).length === 0) continue;
        const mainReads =
          !mainStopped &&
          !(!mainThisTail && keeps(hold)) &&
          (mainThisTail || item.action === 'revert');
        if (!mainReads) {
          if (!(!thisRuntimeTail && keeps(hold)) && (thisTail || movedRow)) {
            lines.push(
              childNotPreviewed('        ', nestedChildStackName(childStackName, item.op.logicalId))
            );
          }
          continue;
        }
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
              undecided || itemTail,
              mainU || mainItemTail
            )
          ).map((line) => `    ${line}`)
        );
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
      if (!parentUndecided && !CHILD_UNDECIDED.has(revisionMoves)) {
        planned.set(segments[s]!.timestamp, restoredByReplay(segments[s]!, view));
      }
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
