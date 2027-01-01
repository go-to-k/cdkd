// Test-only stand-in: the fail-closed plan of #9598, from `git show 7a7c99fea9:src/cli/commands/rollback/preview.ts`, imports re-pointed.
import { newerIdsLeftBy, newerIdsOf, NOTHING_NEWER } from '../../../../src/state/newer-ids.js';
import { restoredByReplay } from '../../../../src/deployment/rollback-executor/restored-records.js';
import {
  childFailedOpLeftWarning,
  nestedChildFailedOps,
} from '../../../../src/deployment/nested-child-failed-ops.js';
import { logicalIdShown, resourceTypeShown } from '../../../../src/provisioning/composite-id.js';
import { plainOrDescribed } from '../../../../src/utils/pasteable-command.js';
import {
  createRefusedForTakenName,
  nameTakenCreateNote,
} from '../../../../src/deployment/rollback-executor/plan/name-taken-create.js';
import { ProviderRegistry } from '../../../../src/provisioning/provider-registry.js';
import {
  addReaderStops,
  linkStop,
  linkStopItems,
  noteChildStop,
  resetStops,
} from '../../../../src/cli/commands/rollback/preview-link-stops.js';
import { childListed, rowsAtStart } from '../../../../src/cli/commands/rollback/preview-listed-rows.js';
import {
  nestedChildStackName,
  newerJournalIds,
  revertedNestedRowIds,
} from '../../../../src/deployment/nested-child-journal.js';
import { isNestedRecordName } from '../../../../src/state/nested-stack-name.js';
import { orphanReaders } from '../../../../src/deployment/rollback-executor/plan.js';
import {
  type PlannedReader,
  PlannedRepoints,
  predictHolds,
  repointReplacesLabel,
  writesUnknownIds,
} from './preview-holds.js';
import {
  planRollback,
  planFailedOps,
  recheckFailedPlan,
} from '../../../../src/deployment/rollback-executor.js';
import type { ResourceState, SupersededResourceRecord } from '../../../../src/types/state.js';
import { splitImportedOps } from '../../../../src/types/rollback-journal.js';
import { malformedJournalText, STATE_NOT_READ } from '../../../../src/deployment/unsettled-key-holds.js';
import type { S3StateBackend } from '../../../../src/state/s3-state-backend.js';
import { asIsMessage, isPasteableIdent, safeMsg } from '../../../../src/utils/display-safe.js';
import type { StateSetup } from '../../../../src/cli/commands/state.js';
import type { ConsoleLogger } from '../../../../src/utils/logger.js';
import type { LeftLiveReaderCopy, RollbackJournal } from '../../../../src/types/rollback-journal.js';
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
} from '../../../../src/cli/commands/rollback/render.js';
import type { RollbackOptions } from '../../../../src/cli/commands/rollback/options.js';
import { PlannedGate, afterCompletedPass, childNotPreviewed } from '../../../../src/cli/commands/rollback/preview-left-live.js';
import { NO_READS, PlanWalk, newVisit, rowKeys, silentLogger } from '../../../../src/cli/commands/rollback/preview-walk.js';
import {
  applyFailedPlanToPreview,
  applyPlanToPreview,
  mayYetSettle,
  plannedFailure,
  proofsInDoubt,
} from '../../../../src/cli/commands/rollback/preview-apply.js';

export {
  applyFailedPlanToPreview,
  applyPlanToPreview,
  planItemWillBeRefused,
} from '../../../../src/cli/commands/rollback/preview-apply.js';
import {
  childDoubts,
  plannedKey,
  plannedSegments,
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
  copiesBeside,
  newerRetainedCreates,
} from '../../../../src/deployment/rollback-executor/newer-readers-preflight.js';
import {
  loadNewerSegmentMoves,
  loadSegmentMoves,
  replayMovesOf,
  withRevisionReaderProperties,
  type RevisionMoves,
} from '../../../../src/deployment/rollback-executor/revision-readers.js';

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
  const tree = newVisit();
  await printPass(
    { ...ctx, logger: silentLogger(ctx.logger), planStateView: structuredClone(ctx.planStateView) },
    new PlanWalk(true, tree, ctx.logger)
  );
  await printPass(
    { ...ctx, setup: { ...ctx.setup, stateBackend: NO_READS } as StateSetup },
    new PlanWalk(false, tree, ctx.logger)
  );
}

async function printPass(ctx: RollbackPlanPreviewContext, walk: PlanWalk): Promise<void> {
  resetStops();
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
  // Before any restore: the record of a newer replacement's new copy carries its policy.
  const planAtStart = structuredClone(planStateView);
  const journalOps = journal.segments.flatMap((segment) => segment.operations);
  // The run's listed copies, which a reversal that keeps its new copy adds to.
  // As `recordsToReplay` before the run's first step: a copy a record holds is no longer listed.
  const listedRows = rowsAtStart(ctx.listedCopies, planStateView);
  const gate = new PlannedGate();
  gate.startWith(listedRows);
  walk.silence(repoints as never, gate);
  // Set once a row the run decides at run time is planned: older segments then show every delete.
  let undecided = false;
  // Set once a move decides a segment's newer-reader check: the plan then walks what main never
  // walked, so it must not ask AWS anything whose answer the run reuses.
  let guessed = false;
  // Main's own `undecided`, set only by a row decided at run time: where main's plan stops.
  let mainUndecided = false;
  const wrote = { value: false };
  const replayedFailed = new Set<string>();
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
    // What a newer segment's run keeps by policy is known only then.
    const mayLeave = newerRetainedCreates(
      journal.segments.slice(s + 1).map((n) => ({
        operations: n.operations,
        failedOperations: failedOpsToReplay(
          n.failedOperations ?? [],
          options.revertFailed === true,
          orphanLogicalIds
        ),
      })),
      [planAtStart, planStateView]
    );
    const hitBy = (ids: ReadonlySet<string>, kept: readonly LeftLiveReaderCopy[] = []) =>
      newerReaderHit({
        operations: completedOps.replay,
        failedOperations: failedToReplay,
        stateResources: planStateView,
        newerIds: ids,
        orphanLogicalIds,
        moves,
        orphanedReaders,
        ...copiesBeside(undefined, journal, segment, kept),
      });
    // Only the message and this check take the ones in doubt: an older segment decides them anew.
    const sureHit = hitBy(newerIds);
    // A replayed failed op voids a proof only on an id a newer segment completed or this one
    // supersedes: the run's newer ids hold no other.
    const newerDone = new Set(
      journal.segments.slice(s + 1).flatMap((n) => n.operations.map((op) => op.logicalId))
    );
    const strippable = [...replayedFailed].filter(
      (id) => newerDone.has(id) || (segment.supersededLogicalIds ?? []).includes(id)
    );
    // The run strips a failed op it replays before the pop, unless that save fails: what it wrote may
    // be newer. One it leaves stays journaled, which the sure check already reads.
    const newerHit =
      sureHit ??
      hitBy(newerIds, mayLeave) ??
      hitBy(new Set([...newerIds, ...unsure, ...strippable]), mayLeave);
    for (const op of failedToReplay) replayedFailed.add(op.logicalId);
    // A move may change what this segment's ops or a newer segment's resources read, and rewrite a
    // record a proof names: show the check as possible, and from here every op's worst case.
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
      !(
        sureHit.copy === undefined &&
        mayYetSettle(planStateView, sureHit.reader, options.revertFailed ? popped.failed : [])
      );
    if (newerHit !== undefined) {
      const refusal = newerReaderRefusal(
        newerHit,
        stackName,
        isNestedRecordName(stackName)
      ).message;
      // The run proves a reader its newer replay strips: past main's stop, the overlay says may.
      const stops = walk.recording
        ? mainStops
        : mainStops &&
          !(
            sureHit!.copy === undefined && mayYetSettle(planStateView, sureHit!.reader, strippable)
          );
      if (!undecided && !moveDecides && stops) {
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
    const failedReaders: PlannedReader[] = [];
    if (failedOps.replay.length > 0) {
      if (failedToReplay.length > 0) {
        // Past a verdict only the run decides, the plan asks AWS nothing: the re-check notes what
        // it proves on the op, which the run reads, and main never asks it here.
        const planned = planFailedOps(failedToReplay, planStateView, moves);
        const failedPlan = await inSegmentScope(segment, () =>
          walk.recheck(
            s,
            planned,
            guessed
              ? undefined
              : () =>
                  recheckFailedPlan(planned, planStateView, {
                    providerRegistry,
                    region,
                    logger: walk.logger,
                  })
          )
        );
        // The failed pass moves what it re-creates before the sweep meets its own skipped rows.
        const failedReached = repoints.note(
          failedPlan.map((item) => item.op),
          planStateView,
          new Set(),
          true
        );
        const failedHeld = gate.held(
          failedPlan,
          () => false,
          afterCompletedPass(failedToReplay, planStateView, completedOps.replay)
        );
        const failedRows = rowKeys(`${s}|f`, failedPlan);
        for (const [i, item] of failedPlan.entries()) {
          const reader = repoints.reaches(item.op, startView[item.op.logicalId]);
          if (reader !== undefined) failedReaders.push(reader);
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
          const decided = tail || failedHeld.has(item) || reader !== undefined;
          const mainReads = !guessed && (tail || !item.action.startsWith('skip-'));
          const row = failedRows[i]!;
          const into = walk.descend(
            row,
            mainReads,
            nestedChildStackName(stackName, item.op.logicalId)
          );
          if (into === undefined) {
            if (decided)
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
              undecided || (!walk.recording && decided),
              undecided || (!walk.recording && decided),
              into
            )) {
              logger.info(line);
            }
          }
        }
        for (const reader of repoints.readers(failedReached, startView, segmentIds)) {
          failedReaders.push(reader);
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
    const linkStops = linkStopItems(plan, planStateView, replayMovesOf(moves));
    addReaderStops(linkStops, failedReaders, planStateView, replayMovesOf(moves), orphanLogicalIds);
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
    const rowIds = rowKeys(`${s}|c`, plan);
    for (const [i, item] of plan.entries()) {
      const hold = held.get(item);
      const moved = rowRepoints(startView, item, readersAfter, repoints);
      addReaderStops(linkStops, moved, planStateView, replayMovesOf(moves), orphanLogicalIds);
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
      // Only a reverted row replays its child; a moved row may revert after all: the run decides.
      const movedRow = moved.some((r) => r.logicalId === item.op.logicalId);
      if (revertedNestedRowIds([item.op]).length === 0) continue;
      // As main's plan: a held row it shows outside its tail replays no child.
      const mainReads =
        !guessed &&
        (thisTail ||
          (item.action === 'revert' &&
            (hold === undefined || hold === 'runtime' || hold === 'kept-listed')));
      const decided = thisTail || movedRow || gateHeld.has(item) || hold === 'runtime';
      const row = rowIds[i]!;
      const into = walk.descend(row, mainReads, nestedChildStackName(stackName, item.op.logicalId));
      if (into === undefined) {
        if (decided)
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
        undecided,
        into
      )) {
        logger.info(line);
      }
    }
    applyPlanToPreview(
      plan.filter((item) => !keeps(held.get(item))),
      planStateView,
      options.skipFinalSnapshot === true
    );
    // Main's rows stay shown past the stop, each as the run's to decide.
    if (
      linkStop(stackName, linkStops, undecided || itemTail, walk.recording, (l) => logger.info(l))
    )
      undecided = true;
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

/** The children whose plan met a row decided at run time. */
const CHILD_UNDECIDED = new WeakSet<RevisionMoves>();
/** By child, the re-points its revert may send, carried across parent segments as its moves are. */
const CHILD_REPOINTS = new WeakMap<RevisionMoves, PlannedRepoints>();
/** By child, whether its run's delete registry may hold a delete, carried across parent segments. */
const CHILD_GATE = new WeakMap<RevisionMoves, PlannedGate>();
/** By child, whether its revert has written yet (preview-holds.ts `wrote`). */
const CHILD_WROTE = new WeakMap<RevisionMoves, { value: boolean }>();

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
  /** Main's `parentUndecided`, for main's walk when called with no walk of its parent. */
  mainParentUndecided = parentUndecided,
  walk?: PlanWalk
): Promise<string[]> {
  if (walk !== undefined) {
    return previewChildPass(
      backend,
      childStackName,
      region,
      runId,
      skipFinalSnapshot,
      childViews,
      childMoves,
      parentUndecided,
      walk
    );
  }
  const views = ownOf(MAIN_VIEWS, childViews);
  const moves = ownOf(MAIN_MOVES, childMoves);
  const tree = newVisit();
  const quiet = silentLogger({} as never);
  await previewChildPass(
    backend,
    childStackName,
    region,
    runId,
    skipFinalSnapshot,
    views,
    moves,
    mainParentUndecided,
    new PlanWalk(true, tree, quiet)
  );
  return previewChildPass(
    NO_READS,
    childStackName,
    region,
    runId,
    skipFinalSnapshot,
    childViews,
    childMoves,
    parentUndecided,
    new PlanWalk(false, tree, quiet)
  );
}

/** Main's walk's own copy of each child map a direct preview's caller carries, kept as long. */
const MAIN_VIEWS = new WeakMap<object, Map<string, Record<string, ResourceState>>>();
const MAIN_MOVES = new WeakMap<object, Map<string, RevisionMoves>>();

function ownOf<V>(own: WeakMap<object, Map<string, V>>, theirs: Map<string, V>): Map<string, V> {
  let mine = own.get(theirs);
  if (mine === undefined) own.set(theirs, (mine = new Map()));
  return mine;
}

async function previewChildPass(
  backend: Pick<S3StateBackend, 'getState' | 'loadRollbackJournal'>,
  childStackName: string,
  region: string,
  runId: string | undefined,
  skipFinalSnapshot: boolean,
  childViews: Map<string, Record<string, ResourceState>>,
  childMoves: Map<string, RevisionMoves>,
  parentUndecided: boolean,
  walk: PlanWalk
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
  const { state: childStateRead, both } = walk.childRead(() => {
    const state = backend.getState(childStackName, region, { readOnly: true });
    return {
      state,
      both: Promise.all([state, backend.loadRollbackJournal(childStackName, region)]),
    };
  });
  try {
    const [childState, journal] = await both;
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
      planned.has(plannedKey(segment))
    );
    for (const segment of segments) planned.set(plannedKey(segment), {});
    let childGate = CHILD_GATE.get(revisionMoves);
    if (childGate === undefined) {
      CHILD_GATE.set(revisionMoves, (childGate = new PlannedGate()));
      childGate.startChild(journal?.segments ?? []);
      childGate.startWith(childState.state.supersededResources ?? []);
    }
    walk.silence(repoints as never, childGate);
    let ownStop: 'sure' | 'may' | undefined;
    // Where main's walk stops this pass: a later parent segment previews the child from that view.
    let mainView: Record<string, ResourceState> | undefined;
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
        (segment, at, all) => at > all.indexOf(segments[s]!) && planned.has(plannedKey(segment))
      );
      const unsure = proofsInDoubt(
        Object.assign(
          {},
          segments[s]!.restoredRecords,
          ...newer.flatMap((n) => [n.restoredRecords, planned.get(plannedKey(n))])
        ),
        newer,
        view
      );
      const hitBy = (ids: ReadonlySet<string>, kept: readonly LeftLiveReaderCopy[] = []) =>
        newerReaderHit({
          operations: childOps.replay,
          failedOperations: failed.replay.get(segments[s]!) ?? [],
          stateResources: view,
          newerIds: ids,
          orphanLogicalIds: new Set(),
          moves: revisionMoves,
          ...copiesBeside(undefined, journal ?? undefined, segments[s]!, kept),
        });
      const newerIds = newerJournalIds(journal?.segments ?? [], segments[s]!, view, (newer) =>
        planned.get(plannedKey(newer))
      );
      const mayLeave = newerRetainedCreates(
        newer.map((n) => ({
          operations: n.operations,
          failedOperations: failed.replay.get(n) ?? [],
        })),
        [childState.state.resources, view]
      );
      const sureHit = hitBy(newerIds);
      const doubted = childDoubts(
        journal?.segments ?? [],
        segments[s]!,
        planned,
        failed.replay,
        view,
        segments
      );
      const newerHit =
        sureHit ??
        hitBy(newerIds, mayLeave) ??
        hitBy(new Set([...newerIds, ...unsure, ...doubted]), mayLeave);
      let undecided = parentUndecided || CHILD_UNDECIDED.has(revisionMoves);
      const revertedNow = (journal?.segments ?? [])
        .filter((segment) => planned.has(plannedKey(segment)))
        .flatMap((segment) => (segment.failedOperations ?? []).map((op) => op.logicalId));
      // A move may rewrite a record a newer proof names: every id a newer segment wrote counts.
      const wroteNewer = (journal?.segments ?? [])
        .slice((journal?.segments ?? []).indexOf(segments[s]!) + 1)
        .flatMap((n) => [...n.operations, ...(n.failedOperations ?? [])].map((op) => op.logicalId));
      const moveDecides = repoints.mayDecideNewerCheck(
        new Set([...newerIds, ...wroteNewer, ...(segments[s]!.supersededLogicalIds ?? [])]),
        [...segments[s]!.operations, ...(segments[s]!.failedOperations ?? [])]
      );
      if (!walk.recording && walk.mainStoppedAt(s)) mainView ??= { ...view };
      if (newerHit !== undefined) {
        const refusal = newerReaderRefusal(newerHit, childStackName, true).message;
        if (
          !undecided &&
          !moveDecides &&
          sureHit !== undefined &&
          !(newerHit.copy === undefined && mayYetSettle(view, newerHit.reader, revertedNow))
        ) {
          walk.stopsAt(s);
          lines.push(safeMsg`    REFUSED: ${asIsMessage(refusal)}`);
          break;
        }
        // Past a refusal the run may make, the child's view is a guess for every later parent segment.
        if (
          !walk.recording &&
          sureHit !== undefined &&
          !(sureHit.copy === undefined && mayYetSettle(view, sureHit.reader, revertedNow))
        ) {
          CHILD_UNDECIDED.add(revisionMoves);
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
      const failedRows = rowKeys(`${s}|f`, failedPlan);
      const failedReaders: PlannedReader[] = [];
      for (const [i, item] of failedPlan.entries()) {
        const reader = repoints.reaches(item.op, startView[item.op.logicalId]);
        if (reader !== undefined) failedReaders.push(reader);
        const rowTail = undecided || failedHeld.has(item);
        if (rowTail || reader === undefined || !repointReplacesLabel(item.action)) {
          if (rowTail) lines.push(`    ${undecidedLabel(item.op)}`);
          if (reader === undefined || !repointReplacesLabel(item.action)) {
            lines.push(`    ${failedActionLabel(item, skipFinalSnapshot, failedPlan)}`);
          }
        }
        if (reader !== undefined) lines.push(`    ${repointLabel(reader, reader.upstreams)}`);
        if (revertedNestedRowIds([item.op]).length === 0) continue;
        const decided = rowTail || reader !== undefined;
        const mainReads = undecided || !item.action.startsWith('skip-');
        const row = failedRows[i]!;
        const into = walk.descend(
          row,
          mainReads,
          nestedChildStackName(childStackName, item.op.logicalId)
        );
        if (into === undefined) {
          if (decided)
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
              undecided || (!walk.recording && decided),
              undecided || (!walk.recording && decided),
              into
            )
          ).map((line) => `    ${line}`)
        );
      }
      const swept = repoints.readers(failedReached, startView, segmentIds);
      failedReaders.push(...swept);
      for (const reader of swept) lines.push(`    ${repointLabel(reader, reader.upstreams)}`);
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
      const linkStops = linkStopItems(childPlan, view, replayMovesOf(revisionMoves));
      addReaderStops(linkStops, failedReaders, view, replayMovesOf(revisionMoves), new Set());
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
      const rowIds = rowKeys(`${s}|c`, childPlan);
      for (const [i, item] of childPlan.entries()) {
        const hold = held.get(item);
        const thisTail = itemTail || gateHeld.has(item);
        const thisRuntimeTail = runtimeTail;
        if (hold === 'runtime') runtimeTail = true;
        if (hold === 'runtime' || movers.has(item.op.logicalId) || gateHeld.has(item)) {
          itemTail = true;
        }
        const moved = rowRepoints(startView, item, readersAfter, repoints);
        addReaderStops(linkStops, moved, view, replayMovesOf(revisionMoves), new Set());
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
        const decided = thisTail || movedRow || hold === 'runtime';
        const mainReads = !(!thisTail && keeps(hold)) && (thisTail || item.action === 'revert');
        const row = rowIds[i]!;
        const into = walk.descend(
          row,
          mainReads,
          nestedChildStackName(childStackName, item.op.logicalId)
        );
        if (into === undefined) {
          if (!(!thisRuntimeTail && keeps(hold)) && decided) {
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
              undecided || itemTail,
              into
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
      const proof = walk.proof(s, () =>
        parentUndecided || CHILD_UNDECIDED.has(revisionMoves)
          ? undefined
          : restoredByReplay(segments[s]!, view)
      );
      if (proof !== undefined) planned.set(plannedKey(segments[s]!), proof);
      const stop = linkStop(childStackName, linkStops, undecided || itemTail, walk.recording, (l) =>
        lines.push(l)
      );
      if (stop !== undefined) {
        undecided = true;
        CHILD_UNDECIDED.add(revisionMoves);
        ownStop = ownStop === 'sure' ? ownStop : stop;
      }
    }
    noteChildStop(childStackName, ownStop);
    if (mainView !== undefined) {
      for (const id of Object.keys(view)) delete view[id];
      Object.assign(view, mainView);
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
