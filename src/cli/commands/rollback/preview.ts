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
import {
  deleteFirstBlockers,
  movedIdLeftForCleanup,
  orphanReaders,
} from '../../../deployment/rollback-executor/plan.js';
import { startedCredentialReaders } from '../../../deployment/credential-rotation-marks.js';
import { reversalDeletesFirst } from '../../../deployment/rollback-executor/replay-reverse-replacement.js';
import { canRecordSuperseded } from '../../../deployment/superseded-resources.js';
import { rollbackRetainsNewResource } from '../../../deployment/rollback-executor/messages.js';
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
import { listedCopyReaders } from '../../../deployment/rollback-executor/listed-copy-readers.js';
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
      logger.info(
        safeMsg`    REFUSED: ${asIsMessage(newerReaderRefusal(newerHit, stackName, isNestedRecordName(stackName)).message)}`
      );
      break;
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
              childMoves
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
    const plan = planRollback(
      completedOps.replay.map((op) => withRevisionReaderProperties(op, moves)),
      planStateView,
      orphanLogicalIds,
      replayMovesOf(moves)
    );
    const held = planHolds(
      plan,
      planStateView,
      listedNotCleaned(ctx.listedCopies, journal.segments),
      failedToReplay,
      false
    );
    for (const item of plan) {
      if (held.has(item)) {
        logger.info(heldLabel(item));
        continue;
      }
      logger.info(actionLabel(item, options.skipFinalSnapshot === true));
      // Only a reverted row replays its child; any other leaves the child's journal as it is.
      if (item.action === 'revert' && revertedNestedRowIds([item.op]).length > 0) {
        for (const line of await previewNestedChildRevert(
          setup.stateBackend,
          nestedChildStackName(stackName, item.op.logicalId),
          region,
          segment.runId,
          options.skipFinalSnapshot === true,
          childViews,
          childMoves
        )) {
          logger.info(line);
        }
      }
    }
    applyPlanToPreview(
      plan.filter((item) => !held.has(item)),
      planStateView,
      options.skipFinalSnapshot === true
    );
    // A segment the run fails is never popped: what it leaves binds no older one.
    if (
      !failedPlanFails &&
      !plan.some((item) =>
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
const RESTORING: ReadonlySet<string> = new Set([
  'revert',
  'reverse-replacement',
  'reverse-replacement-readopt',
]);

/**
 * The reversals the run holds because a copy listed for the next deploy reads the new copy
 * (replay-completed.ts `listedReadersOf`). Other holds depend on what the replay meets.
 */
function planHolds(
  plan: readonly RollbackPlanItem[],
  view: Record<string, ResourceState>,
  listed: readonly SupersededResourceRecord[],
  failedOps: readonly FailedOpPlanItem['op'][],
  nested: boolean
): Set<RollbackPlanItem> {
  const restored = new Map(
    plan.flatMap((item) =>
      RESTORING.has(item.action) && item.op.previousState
        ? [[item.op.logicalId, item.op.previousState] as const]
        : []
    )
  );
  // Computed apart from the run's own marks (plan/delete-first.ts), which the run sets later.
  const blockers = deleteFirstBlockers(
    plan.map((item) => item.op),
    failedOps
  );
  const held = new Set(
    plan.filter((item) => {
      const current = view[item.op.logicalId];
      if (current === undefined) return false;
      const readers = listedCopyReaders(item.op.logicalId, listed, view, restored).length;
      // replay-orphan-delete.ts: a created resource a listed copy reads is kept.
      if (item.op.changeType === 'CREATE' && item.action.startsWith('delete')) return readers > 0;
      if (item.action !== 'reverse-replacement' || readers === 0) return false;
      if (rollbackRetainsNewResource(current)) return false;
      // An old copy that may survive is read from AWS first, and may be re-adopted: not predicted.
      if (item.op.oldResourceMaySurvive !== undefined) return false;
      // replay-scope.ts `refuseRemovingOrphanReadersCopy`: a create-first reversal keeps the new
      // copy listed instead; a new key a started reader may hold goes create-first.
      const started = startedCredentialReaders(item.op, nested).length > 0;
      return (
        (reversalDeletesFirst(item.op, current, blockers.get(item.op)) && !started) ||
        !canRecordSuperseded(current, {})
      );
    })
  );
  // unrestored-replacements.ts `heldBehind`: an old record depending on a held reversal is kept;
  // only a held reversal is an unrestored copy that holds others.
  for (let grew = true; grew;) {
    grew = false;
    const ids = new Set(
      [...held].filter((item) => item.action === 'reverse-replacement').map((i) => i.op.logicalId)
    );
    for (const item of plan) {
      const deps = item.op.previousState?.dependencies ?? [];
      if (held.has(item) || !RESTORING.has(item.action) || !deps.some((d) => ids.has(d))) continue;
      held.add(item);
      grew = true;
    }
  }
  return held;
}

/** A listed copy a moved-id cleanup of the journal deletes during the run holds nothing for long. */
function listedNotCleaned(
  listed: readonly SupersededResourceRecord[] | undefined,
  segments: readonly { operations: readonly RollbackPlanItem['op'][] }[]
): SupersededResourceRecord[] {
  const cleaned = segments.flatMap((segment) =>
    segment.operations
      .filter(movedIdLeftForCleanup)
      .map((op) => [op.logicalId, op.previousState!.physicalId])
  );
  return (listed ?? []).filter(
    (row) =>
      !cleaned.some(
        ([id, physicalId]) => row.logicalId === id && row.state.physicalId === physicalId
      )
  );
}

function heldLabel(item: RollbackPlanItem): string {
  return (
    `  - keep     ${safe(item.op.logicalId)} (${safe(item.op.resourceType)}) — a copy listed ` +
    `for the next deploy reads it or what it depends on, so it is left as the deploy made it`
  );
}

/** As the run's pop: what this segment leaves in the record is no older op's copy (#9446). */
function markPlannedLeft(
  moves: RevisionMoves,
  plan: readonly RollbackPlanItem[],
  held: ReadonlySet<RollbackPlanItem>,
  view: Record<string, ResourceState>,
  segment: Parameters<typeof takeLeftCopies>[1]
): void {
  const notUndone = new Set(
    plan.filter((item) => held.has(item) || NOT_UNDONE.has(item.action)).map((item) => item.op)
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
  childMoves: Map<string, RevisionMoves> = new Map()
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
      if (newerHit !== undefined) {
        const refusal = newerReaderRefusal(newerHit, childStackName, true).message;
        lines.push(safeMsg`    REFUSED: ${asIsMessage(refusal)}`);
        break;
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
              childMoves
            )
          ).map((line) => `    ${line}`)
        );
      }
      applyFailedPlanToPreview(failedPlan, view, skipFinalSnapshot);
      const childPlan = planRollback(
        childOps.replay.map((op) => withRevisionReaderProperties(op, revisionMoves)),
        view,
        new Set<string>(),
        replayMovesOf(revisionMoves),
        { outputsPublished: true }
      );
      const held = planHolds(
        childPlan,
        view,
        listedNotCleaned(childState.state.supersededResources, segments),
        failed.replay.get(segments[s]!) ?? [],
        true
      );
      for (const item of childPlan) {
        lines.push(
          `    ${held.has(item) ? heldLabel(item) : actionLabel(item, skipFinalSnapshot, true)}`
        );
      }
      applyPlanToPreview(
        childPlan.filter((item) => !held.has(item)),
        view,
        skipFinalSnapshot
      );
      const fails =
        failedPlan.some((item) =>
          plannedFailure(item, skipFinalSnapshot, item.op.attemptedProperties)
        ) || childPlan.some((item) => plannedFailure(item, skipFinalSnapshot, item.op.properties));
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
