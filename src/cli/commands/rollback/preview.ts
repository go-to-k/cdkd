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
import { predictHolds, type PlannedHold } from './preview-holds.js';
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
  const childViews = new Map<string, Record<string, ResourceState>>();
  const childMoves = new Map<string, RevisionMoves>();
  // The op ids each pop carries onto the next older segment.
  const poppedIds = new Set<string>();
  const orphanedReaders = orphanReaders(journal.segments, planStateView, orphanLogicalIds);
  const journalOps = journal.segments.flatMap((segment) => segment.operations);
  // The run's listed copies, which a reversal that keeps its new copy adds to.
  const listedRows = [...(ctx.listedCopies ?? [])];
  // Set once a row the run decides at run time is planned: older segments then show every delete.
  let undecided = false;
  // The view where every such row is kept, planned beside the main one from then on.
  let keptView: Record<string, ResourceState> | undefined;
  for (let s = journal.segments.length - 1; s >= 0; s--) {
    const segment = journal.segments[s]!;
    logger.info(
      `\n  Segment ${s + 1}/${journal.segments.length} (${safe(segment.reason)}${segment.runId ? `, run ${safe(segment.runId)}` : ''}):`
    );
    const failedOps = splitImportedOps(segment.failedOperations ?? [], segment);
    const completedOps = splitImportedOps(segment.operations, segment, orphanLogicalIds);
    loadSegmentMoves(moves, segment);
    const failedToReplay = failedOpsToReplay(
      failedOps.replay,
      options.revertFailed === true,
      orphanLogicalIds
    );
    const newerHit = newerReaderHit({
      operations: completedOps.replay,
      failedOperations: failedToReplay,
      stateResources: planStateView,
      newerIds: new Set([...poppedIds, ...(segment.supersededLogicalIds ?? [])]),
      orphanLogicalIds,
      moves,
      orphanedReaders,
    });
    if (newerHit !== undefined) {
      const refusal = newerReaderRefusal(
        newerHit,
        stackName,
        isNestedRecordName(stackName)
      ).message;
      if (!undecided) {
        logger.info(safeMsg`    REFUSED: ${asIsMessage(refusal)}`);
        break;
      }
      // What a newer segment's undecided row leaves decides whether this one runs: show its ops.
      logger.info(safeMsg`    May be REFUSED at run time: ${asIsMessage(refusal)}`);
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
    if (failedOps.replay.length > 0) {
      if (failedToReplay.length > 0) {
        const failedPlan = await inSegmentScope(segment, () =>
          recheckFailedPlan(planFailedOps(failedToReplay, planStateView, moves), planStateView, {
            providerRegistry,
            region,
            logger,
          })
        );
        for (const item of failedPlan) {
          logger.info(failedActionLabel(item, options.skipFinalSnapshot === true, failedPlan));
          if (!item.action.startsWith('skip-') && revertedNestedRowIds([item.op]).length > 0) {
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
        applyFailedPlanToPreview(failedPlan, planStateView, options.skipFinalSnapshot === true);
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
    const planOps = completedOps.replay.map((op) => withRevisionReaderProperties(op, moves));
    const plan = planRollback(planOps, planStateView, orphanLogicalIds, replayMovesOf(moves));
    const keptPlan =
      keptView === undefined
        ? undefined
        : planRollback(planOps, keptView, orphanLogicalIds, replayMovesOf(moves));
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
    });
    const runtimeHere = [...held.values()].includes('runtime');
    if (runtimeHere) undecided = true;
    if (runtimeHere && keptView === undefined) keptView = structuredClone(planStateView);
    for (const item of plan) {
      const hold = held.get(item);
      if (hold !== undefined && hold !== 'runtime' && hold !== 'kept-listed') {
        logger.info(heldLabel(item, hold));
        continue;
      }
      logger.info(holdLabel(actionLabel(item, options.skipFinalSnapshot === true), hold));
      const alt = keptPlan?.find((other) => other.op === item.op);
      if (alt !== undefined && alt.action !== item.action) {
        logger.info(
          `    or, if a row decided at run time is kept:${actionLabel(alt, options.skipFinalSnapshot === true).slice(1)}`
        );
      }
      // Only a reverted row replays its child; any other leaves the child's journal as it is.
      if (item.action === 'revert' && revertedNestedRowIds([item.op]).length > 0) {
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
    if (keptView !== undefined) {
      const kept = keptPlan ?? plan;
      const keptOps = new Set(
        plan
          .filter((item) => keeps(held.get(item)) || held.get(item) === 'runtime')
          .map((i) => i.op)
      );
      applyPlanToPreview(
        kept.filter((item) => !keptOps.has(item.op)),
        keptView,
        options.skipFinalSnapshot === true
      );
    }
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
/** A hold that leaves the record on the deploy's copy. */
function keeps(hold: PlannedHold | undefined): boolean {
  return hold === 'held' || hold === 'in-use';
}

function heldLabel(item: RollbackPlanItem, hold: 'held' | 'in-use'): string {
  const head = `${safe(item.op.logicalId)} (${safe(item.op.resourceType)})`;
  return hold === 'held'
    ? `  - keep     ${head} — a resource the rollback keeps still uses it, so it is left as ` +
        `the deploy made it`
    : `  - (REFUSED) ${head} — a resource the rollback keeps still uses its new copy: the ` +
        `rollback stops here and keeps the journal`;
}

/** The run's own verdict on a row's readers, written into its plan line. */
function holdLabel(label: string, hold: PlannedHold | undefined): string {
  if (hold === 'kept-listed') {
    return label.replace(/delete new/, 'keep new listed for the next deploy, which still reads it');
  }
  if (hold === 'runtime') {
    return label.replace(/^ {2}- /, '  - (decided at run time; if not kept) ');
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
/** By child, its records where every such row is kept. */
const CHILD_KEPT_VIEW = new WeakMap<RevisionMoves, Record<string, ResourceState>>();

/** By child, the listed copies as its revert grows them across parent segments. */
const CHILD_LISTED = new WeakMap<RevisionMoves, SupersededResourceRecord[]>();

function childListed(
  rows: readonly SupersededResourceRecord[] | undefined,
  moves: RevisionMoves
): SupersededResourceRecord[] {
  let listed = CHILD_LISTED.get(moves);
  if (listed === undefined) CHILD_LISTED.set(moves, (listed = [...(rows ?? [])]));
  return listed;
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
    // As the revert does: a newer parent run's child segment it does not replay still binds.
    const planned = plannedSegments(revisionMoves);
    loadNewerSegmentMoves(revisionMoves, journal?.segments ?? [], segments, view, (segment) =>
      planned.has(segment.timestamp)
    );
    for (const segment of segments) planned.add(segment.timestamp);
    for (let s = segments.length - 1; s >= 0; s--) {
      loadSegmentMoves(revisionMoves, segments[s]!);
      const childOps = splitImportedOps(segments[s]!.operations, segments[s]!);
      for (const op of childOps.imported) lines.push(`    ${importedOpLabel(op)}`);
      for (const op of childOps.displaced) lines.push(`    ${displacedOpLabel(op, segments[s]!)}`);
      const newerHit = newerReaderHit({
        operations: childOps.replay,
        failedOperations: failed.replay.get(segments[s]!) ?? [],
        stateResources: view,
        newerIds: newerJournalIds(journal?.segments ?? [], segments[s]!),
        orphanLogicalIds: new Set(),
        moves: revisionMoves,
      });
      const undecided = parentUndecided || CHILD_UNDECIDED.has(revisionMoves);
      if (newerHit !== undefined) {
        const refusal = newerReaderRefusal(newerHit, childStackName, true).message;
        if (!undecided) {
          lines.push(safeMsg`    REFUSED: ${asIsMessage(refusal)}`);
          break;
        }
        lines.push(safeMsg`    May be REFUSED at run time: ${asIsMessage(refusal)}`);
      }
      const failedPlan = planFailedOps(failed.replay.get(segments[s]!) ?? [], view, revisionMoves);
      for (const item of failedPlan) {
        lines.push(`    ${failedActionLabel(item, skipFinalSnapshot, failedPlan)}`);
        if (item.action.startsWith('skip-') || revertedNestedRowIds([item.op]).length === 0) {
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
      applyFailedPlanToPreview(failedPlan, view, skipFinalSnapshot);
      const childPlanOps = childOps.replay.map((op) =>
        withRevisionReaderProperties(op, revisionMoves)
      );
      const childPlan = planRollback(
        childPlanOps,
        view,
        new Set<string>(),
        replayMovesOf(revisionMoves),
        { outputsPublished: true }
      );
      if (undecided && !CHILD_KEPT_VIEW.has(revisionMoves)) {
        CHILD_KEPT_VIEW.set(revisionMoves, structuredClone(view));
      }
      const childKeptView = CHILD_KEPT_VIEW.get(revisionMoves);
      const childKeptPlan =
        childKeptView === undefined
          ? undefined
          : planRollback(
              childPlanOps,
              childKeptView,
              new Set<string>(),
              replayMovesOf(revisionMoves),
              {
                outputsPublished: true,
              }
            );
      const held = predictHolds({
        plan: childPlan,
        view,
        listed: childListed(childState.state.supersededResources, revisionMoves),
        journalOps: segments.flatMap((segment) => segment.operations),
        failedOps: segments[s]!.failedOperations ?? [],
        orphanLogicalIds: new Set(),
        nested: true,
      });
      if ([...held.values()].includes('runtime')) {
        CHILD_UNDECIDED.add(revisionMoves);
        // The branch where the row is kept, planned beside the main one from here on.
        if (childKeptView === undefined) CHILD_KEPT_VIEW.set(revisionMoves, structuredClone(view));
      }
      for (const item of childPlan) {
        const hold = held.get(item);
        lines.push(
          `    ${
            hold !== undefined && keeps(hold)
              ? heldLabel(item, hold as 'held' | 'in-use')
              : holdLabel(actionLabel(item, skipFinalSnapshot, true), hold)
          }`
        );
        const alt = childKeptPlan?.find((other) => other.op === item.op);
        if (alt !== undefined && alt.action !== item.action) {
          lines.push(
            `      or, if a row decided at run time is kept:${actionLabel(alt, skipFinalSnapshot, true).slice(1)}`
          );
        }
      }
      applyPlanToPreview(
        childPlan.filter((item) => !keeps(held.get(item))),
        view,
        skipFinalSnapshot
      );
      const keptBranch = CHILD_KEPT_VIEW.get(revisionMoves);
      if (keptBranch !== undefined) {
        const keptOps = new Set(
          childPlan
            .filter((item) => keeps(held.get(item)) || held.get(item) === 'runtime')
            .map((item) => item.op)
        );
        applyPlanToPreview(
          (childKeptPlan ?? childPlan).filter((item) => !keptOps.has(item.op)),
          keptBranch,
          skipFinalSnapshot
        );
      }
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
