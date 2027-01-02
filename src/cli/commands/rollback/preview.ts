import { newerIdsLeftBy, newerIdsOf, NOTHING_NEWER } from '../../../state/newer-ids.js';
import { restoredByReplay } from '../../../deployment/rollback-executor/restored-records.js';
import { logicalIdShown, resourceTypeShown } from '../../../provisioning/composite-id.js';
import { plainOrDescribed } from '../../../utils/pasteable-command.js';
import {
  createRefusedForTakenName,
  nameTakenCreateNote,
} from '../../../deployment/rollback-executor/plan/name-taken-create.js';
import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import { addReaderStops, linkStop, linkStopItems, resetStops } from './preview-link-stops.js';
import { rowsAtStart } from './preview-listed-rows.js';
import {
  nestedChildStackName,
  revertedNestedRowIds,
} from '../../../deployment/nested-child-journal.js';
import { isNestedRecordName } from '../../../state/nested-stack-name.js';
import { orphanReaders } from '../../../deployment/rollback-executor/plan.js';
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
} from '../../../deployment/rollback-executor.js';
import type { ResourceState, SupersededResourceRecord } from '../../../types/state.js';
import { splitImportedOps } from '../../../types/rollback-journal.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import type { StateSetup } from '../state.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import type { LeftLiveReaderCopy, RollbackJournal } from '../../../types/rollback-journal.js';
import {
  safe,
  actionLabel,
  importedOpLabel,
  displacedOpLabel,
  failedOpsToReplay,
  failedActionLabel,
  repointLabel,
} from './render.js';
import type { RollbackOptions } from './options.js';
import { PlannedGate, afterCompletedPass, childNotPreviewed } from './preview-left-live.js';
import { NO_READS, PlanWalk, newVisit, rowKeys, silentLogger } from './preview-walk.js';
import {
  applyFailedPlanToPreview,
  applyPlanToPreview,
  mayYetSettle,
  plannedFailure,
  proofsInDoubt,
} from './preview-apply.js';

import { failedPasses, heldLine, holdsFor, olderNotRun } from './segment-finish.js';
export { previewNestedChildRevert } from './preview-child.js';
import { previewNestedChildRevert } from './preview-child.js';
export {
  applyFailedPlanToPreview,
  applyPlanToPreview,
  planItemWillBeRefused,
} from './preview-apply.js';
import { mayMoveReaders } from '../../../deployment/rollback-executor/plan/reader-repoints.js';
import {
  heldLabel,
  holdLabel,
  keeps,
  keptOps,
  markPlannedLeft,
  MOVED_REFUSAL,
  MOVED_HOLD,
  MOVED_MORE,
  readersByUpstream,
  relabels,
  rowRepoints,
  UNDECIDED_REFUSAL,
  UNDECIDED_HOLD,
  UNDECIDED_MORE,
  undecidedLabel,
} from './preview-repoints.js';
import {
  newerReaderRefusal,
  copiesBeside,
  newerRetainedCreates,
} from '../../../deployment/rollback-executor/newer-readers-preflight.js';
import {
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
  walk.silence(repoints, gate);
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
    let heldHere: ReadonlySet<string> = new Set();
    const nested = isNestedRecordName(stackName);
    const movedLine = nested ? MOVED_REFUSAL : MOVED_HOLD;
    const undecidedLine = nested ? UNDECIDED_REFUSAL : UNDECIDED_HOLD;
    logger.info(
      `\n  Segment ${s + 1}/${journal.segments.length} (${safe(segment.reason)}${segment.runId ? `, run ${safe(segment.runId)}` : ''}):`
    );
    const failedOps = splitImportedOps(segment.failedOperations ?? [], segment);
    let completedOps = splitImportedOps(segment.operations, segment, orphanLogicalIds);
    loadSegmentMoves(moves, segment);
    repoints.nextSegment();
    gate.noteSegment(segment);
    const startView = { ...planStateView };
    // As the run's pending set: only a completed op replays its moved record itself. A failed,
    // left or displaced op's resource is swept like any other reader.
    const segmentIds = new Set(completedOps.replay.map((op) => op.logicalId));
    let failedToReplay = failedOpsToReplay(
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
    const passes = failedPasses(failedToReplay, planStateView, completedOps.replay);
    const holdsBy = (ids: ReadonlySet<string>, kept: readonly LeftLiveReaderCopy[] = []) =>
      holdsFor(
        {
          operations: completedOps.replay,
          stateResources: planStateView,
          newerIds: ids,
          orphanLogicalIds,
          moves,
          orphanedReaders,
          ...copiesBeside(undefined, journal, segment, kept),
        },
        passes
      );
    const hitBy = (ids: ReadonlySet<string>, kept: readonly LeftLiveReaderCopy[] = []) =>
      holdsBy(ids, kept).hits[0];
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
    // The run's closure also follows what this segment's failed pass moves, which no check here sees.
    const failedMoves = failedToReplay.some((op) => mayMoveReaders(op, planStateView, true));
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
      const nestedChild = nested;
      const wide = holdsBy(new Set([...newerIds, ...unsure, ...strippable]), mayLeave);
      if (!undecided && !moveDecides && stops) {
        if (nestedChild) {
          logger.info(safeMsg`    REFUSED: ${asIsMessage(refusal)}`);
          break;
        }
        // Only a reader that cannot settle holds for sure; the others are the possible line's.
        const settles = (reader: string): boolean =>
          mayYetSettle(planStateView, reader, options.revertFailed ? popped.failed : []) ||
          (!walk.recording && mayYetSettle(planStateView, reader, strippable));
        const sure = holdsBy(new Set([...newerIds].filter((id) => !settles(id))));
        heldHere = sure.held;
        logger.info(safeMsg`    ${asIsMessage(heldLine(sure))}`);
        const unheld = (op: { logicalId: string }) => !sure.held.has(op.logicalId);
        completedOps = { ...completedOps, replay: completedOps.replay.filter(unheld) };
        failedToReplay = failedToReplay.filter(unheld);
        failedOps.replay = failedOps.replay.filter(unheld);
      } else if (nestedChild) {
        // What a newer segment's undecided row leaves decides whether this one runs: show its ops.
        logger.info(safeMsg`    May be REFUSED at run time: ${asIsMessage(refusal)}`);
      }
      if (!nestedChild) {
        const may = {
          hits: wide.hits,
          held: new Set([...wide.held].filter((id) => !heldHere.has(id))),
          ...(wide.why !== undefined && { why: wide.why }),
        };
        // What a newer row decided at run time keeps may read more than the plan's view shows.
        if (may.held.size > 0)
          logger.info(
            safeMsg`    May be HELD at run time: ${asIsMessage(heldLine(may).slice(5) + (undecided ? UNDECIDED_MORE : '') + (moveDecides || failedMoves ? MOVED_MORE : ''))}`
          );
        else if (undecided) logger.info(UNDECIDED_HOLD);
        else if (failedMoves) logger.info(MOVED_HOLD);
      }
    } else if (moveDecides) logger.info(movedLine);
    else if (undecided && newerIds.size > 0) logger.info(undecidedLine);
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
    // The failed pass may leave a delete the registry holds: every later row is the run's.
    let failedMoved = false;
    // A move reaches only what `touches` names: every other row stays as the plan knows it (#9639).
    const rowTail = (id: string) => tail || repoints.touches(id);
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
          // Unrechecked, a mismatched failed create is the run's to prove and maybe delete.
          const unchecked = guessed && item.action === 'skip-failed-mismatch';
          if (rowTail(item.op.logicalId) || failedHeld.has(item) || unchecked) {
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
          const decided =
            rowTail(item.op.logicalId) || failedHeld.has(item) || reader !== undefined;
          const mainReads = !guessed && (tail || !item.action.startsWith('skip-'));
          const row = failedRows[i]!;
          const into = walk.descend(
            row,
            mainReads,
            nestedChildStackName(stackName, item.op.logicalId)
          );
          if (into === undefined) {
            if (decided || guessed)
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
        if (failedHeld.size > 0) failedMoved = true;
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
    repoints.settleSteps();
    const reached = repoints.note(
      plan.map((item) => item.op),
      startView,
      keptOps(plan, held, (op) => rowTail(op.logicalId), startView)
    );
    const readersAfter = readersByUpstream(plan, repoints.readers(reached, startView, segmentIds));
    const linkStops = linkStopItems(plan, planStateView, replayMovesOf(moves));
    addReaderStops(linkStops, failedReaders, planStateView, replayMovesOf(moves), orphanLogicalIds);
    const gateHeld = gate.held(
      plan,
      (item) => keeps(held.get(item)) || held.get(item) === 'kept-listed'
    );
    if (failedMoved || gateHeld.size > 0) undecided = true;
    // Within the segment too: what follows a row decided at run time meets what it leaves.
    let itemTail = tail || failedMoved;
    const rowIds = rowKeys(`${s}|c`, plan);
    for (const [i, item] of plan.entries()) {
      const hold = held.get(item);
      const moved = rowRepoints(startView, item, readersAfter, repoints);
      addReaderStops(linkStops, moved, planStateView, replayMovesOf(moves), orphanLogicalIds);
      const after = moved.map((r) => repointLabel(r, r.upstreams));
      const touched = repoints.touches(item.op.logicalId);
      repoints.passed(item.op.logicalId);
      if (itemTail || gateHeld.has(item) || touched) {
        logger.info(undecidedLabel(item.op));
        // A refusal the plan knows stays named: the worst case does not say the rollback stops.
        // What the plan knows of the row stays shown, bar a skip a move makes false.
        if (hold === 'in-use' || hold === 'held') logger.info(heldLabel(item, hold));
        else if (!relabels(item, moved)) {
          logger.info(
            holdLabel(actionLabel(item, options.skipFinalSnapshot === true), held.displayed(item))
          );
        }
      } else if (hold !== undefined && hold !== 'runtime' && hold !== 'kept-listed') {
        logger.info(heldLabel(item, hold));
        for (const line of after) logger.info(line);
        continue;
      } else if (!relabels(item, moved)) {
        logger.info(
          holdLabel(actionLabel(item, options.skipFinalSnapshot === true), held.displayed(item))
        );
      }
      for (const line of after) logger.info(line);
      const thisTail = itemTail;
      if (hold === 'runtime' || gateHeld.has(item)) itemTail = true;
      // Only a reverted row replays its child; a moved row may revert after all: the run decides.
      const movedRow = moved.some((r) => r.logicalId === item.op.logicalId);
      if (revertedNestedRowIds([item.op]).length === 0) continue;
      // As main's plan: a held row it shows outside its tail replays no child.
      const mainReads =
        !guessed &&
        (thisTail ||
          (item.action === 'revert' &&
            (hold === undefined || hold === 'runtime' || hold === 'kept-listed')));
      const decided = thisTail || touched || movedRow || gateHeld.has(item) || hold === 'runtime';
      const row = rowIds[i]!;
      const into = walk.descend(row, mainReads, nestedChildStackName(stackName, item.op.logicalId));
      if (into === undefined) {
        if (decided || guessed)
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
        undecided || touched,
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
      linkStop(
        stackName,
        linkStops,
        undecided || itemTail || linkStops.sure.some((i) => repoints.touches(i.op.logicalId)),
        walk.recording,
        (l) => logger.info(l)
      )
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
    if (heldHere.size > 0) {
      if (s > 0) logger.info(olderNotRun(s, heldHere.size));
      break;
    }
    const restored = mainUndecided ? {} : restoredByReplay(segment, planStateView);
    popped = newerIdsLeftBy(segment, newerIds, popped, restored);
  }
}
