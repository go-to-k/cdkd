import { restoredByReplay } from '../../../deployment/rollback-executor/restored-records.js';
import {
  childFailedOpLeftWarning,
  nestedChildFailedOps,
} from '../../../deployment/nested-child-failed-ops.js';
import { addReaderStops, linkStop, linkStopItems, noteChildStop } from './preview-link-stops.js';
import { childListed } from './preview-listed-rows.js';
import {
  nestedChildStackName,
  newerJournalIds,
  revertedNestedRowIds,
} from '../../../deployment/nested-child-journal.js';
import {
  type PlannedReader,
  PlannedRepoints,
  predictHolds,
  repointReplacesLabel,
  writesUnknownIds,
} from './preview-holds.js';
import { planRollback, planFailedOps } from '../../../deployment/rollback-executor.js';
import type { ResourceState } from '../../../types/state.js';
import { splitImportedOps } from '../../../types/rollback-journal.js';
import { malformedJournalText, STATE_NOT_READ } from '../../../deployment/unsettled-key-holds.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import { asIsMessage, isPasteableIdent, safeMsg } from '../../../utils/display-safe.js';
import type { LeftLiveReaderCopy } from '../../../types/rollback-journal.js';
import {
  backendErrorText,
  nestedNameDescribedNote,
  actionLabel,
  importedOpLabel,
  displacedOpLabel,
  failedActionLabel,
  repointLabel,
} from './render.js';
import { PlannedGate, childNotPreviewed } from './preview-left-live.js';
import { NO_READS, PlanWalk, newVisit, rowKeys, silentLogger } from './preview-walk.js';
import {
  applyFailedPlanToPreview,
  applyPlanToPreview,
  mayYetSettle,
  plannedFailure,
  proofsInDoubt,
} from './preview-apply.js';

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
} from '../../../deployment/rollback-executor/newer-readers-preflight.js';
import {
  loadNewerSegmentMoves,
  loadSegmentMoves,
  replayMovesOf,
  withRevisionReaderProperties,
  type RevisionMoves,
} from '../../../deployment/rollback-executor/revision-readers.js';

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
    walk.silence(repoints, childGate);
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
        const rowTail = undecided || failedHeld.has(item) || repoints.touches(item.op.logicalId);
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
      repoints.settleSteps();
      const reached = repoints.note(
        childPlan.map((item) => item.op),
        startView,
        keptOps(childPlan, held, (op) => undecided || repoints!.touches(op.logicalId), startView)
      );
      const readersAfter = readersByUpstream(
        childPlan,
        repoints.readers(reached, startView, segmentIds)
      );
      const linkStops = linkStopItems(childPlan, view, replayMovesOf(revisionMoves));
      addReaderStops(linkStops, failedReaders, view, replayMovesOf(revisionMoves), new Set());
      // As the top-level plan: a move reaches only what `touches` names (#9639).
      const gateHeld = childGate.held(
        childPlan,
        (item) => keeps(held.get(item)) || held.get(item) === 'kept-listed'
      );
      if (failedHeld.size > 0 || gateHeld.size > 0) CHILD_UNDECIDED.add(revisionMoves);
      let itemTail = undecided || failedHeld.size > 0;
      // Only a runtime row makes a hold uncertain: a move's tail keeps a held row held.
      let runtimeTail = undecided;
      const rowIds = rowKeys(`${s}|c`, childPlan);
      for (const [i, item] of childPlan.entries()) {
        const hold = held.get(item);
        const touched = repoints.touches(item.op.logicalId);
        repoints.passed(item.op.logicalId);
        const thisTail = itemTail || gateHeld.has(item) || touched;
        const thisRuntimeTail = runtimeTail;
        if (hold === 'runtime') runtimeTail = true;
        if (hold === 'runtime' || gateHeld.has(item)) itemTail = true;
        const moved = rowRepoints(startView, item, readersAfter, repoints);
        addReaderStops(linkStops, moved, view, replayMovesOf(revisionMoves), new Set());
        if (thisTail || keeps(hold) || !relabels(item, moved)) {
          lines.push(
            `    ${
              thisTail
                ? undecidedLabel(item.op)
                : hold !== undefined && keeps(hold)
                  ? heldLabel(item, hold as 'held' | 'in-use')
                  : holdLabel(actionLabel(item, skipFinalSnapshot, true), held.displayed(item))
            }`
          );
        }
        if (thisTail && !relabels(item, moved)) {
          lines.push(
            `    ${
              hold === 'in-use' || hold === 'held'
                ? heldLabel(item, hold)
                : holdLabel(actionLabel(item, skipFinalSnapshot, true), held.displayed(item))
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
              undecided || itemTail || touched,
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
      const stop = linkStop(
        childStackName,
        linkStops,
        undecided || itemTail || linkStops.sure.some((i) => repoints!.touches(i.op.logicalId)),
        walk.recording,
        (l) => lines.push(l)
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
