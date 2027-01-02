import type { ResourceState, SupersededResourceRecord } from '../../../types/state.js';
import type { CompletedOperation } from '../../../deployment/rollback-executor/types.js';
import type { NewCopyReaders } from '../../../deployment/rollback-executor/replay-scope.js';
import {
  createdDeleteVerdict,
  readoptVerdict,
  restoredRecordsOf,
  reversalOrder,
  reversalVerdict,
} from '../../../deployment/rollback-executor/plan/new-copy-readers.js';
import {
  deleteFirstBlockers,
  isReplacementOp,
  movedIdLeftForCleanup,
  orphanedReaderRefs,
  revertReferences,
} from '../../../deployment/rollback-executor/plan.js';
import {
  heldBehind,
  orphanedReplacements,
  type UnrestoredKind,
} from '../../../deployment/rollback-executor/unrestored-replacements.js';
import { listedCopyReaders } from '../../../deployment/rollback-executor/listed-copy-readers.js';
import {
  dropHeldSuperseded,
  supersededResourcesOf,
} from '../../../deployment/superseded-resources.js';
import { startedCredentialReaders } from '../../../deployment/credential-rotation-marks.js';
import { SURVIVOR_LIVE_READ_TYPES } from '../../../deployment/rollback-executor/replaced-survivor.js';

import type { FailedOperation } from '../../../deployment/rollback-executor/types.js';
import {
  attemptReadsReader,
  attemptSpells,
} from '../../../deployment/rollback-executor/attempt-reads.js';
import type { FailedOpPlanItem, RollbackPlanItem } from '../../../deployment/rollback-executor.js';
import { recreatesDeletedOld } from '../../../deployment/rollback-executor/plan/failed-ops.js';
import {
  mayMoveReaders,
  movedReaders,
} from '../../../deployment/rollback-executor/plan/reader-repoints.js';
import {
  withRevisionReaderProperties,
  type RevisionMoves,
} from '../../../deployment/rollback-executor/revision-readers.js';

/** Whether carried moves change what the op's replay sends. */
function plannedMoveReaches(
  op: CompletedOperation | FailedOperation,
  moves: RevisionMoves
): boolean {
  if (moves.size === 0 || op.changeType === 'CREATE') return false;
  return withRevisionReaderProperties(op as CompletedOperation, moves) !== op;
}
import { isCustomResourceType } from '../../../deployment/export-change-guard.js';
import { canRecordSuperseded } from '../../../deployment/superseded-resources.js';
import { rollbackRetainsNewResource } from '../../../deployment/rollback-executor/messages.js';

export interface PlannedReader {
  logicalId: string;
  resourceType: string;
  upstreams: string[];
  /** Its own op is a replacement, which its moved replay may reverse. */
  replacement?: true;
  /** A custom resource, by either of its records: its update may move its physical id. */
  custom?: true;
}

/**
 * The resources a stack's run may update to read a copy or revision it restores (replay-completed.ts
 * `repointReaders` / `sweepReaders`, `withRevisionReaderProperties`), across its segments. The plan
 * cannot know the id AWS answers, so every resource a step that may move one reaches by recorded
 * dependencies counts. It only ADDS lines: no verdict, hold or record of the plan reads it.
 */
export class PlannedRepoints {
  /** By logical id, what a move of this or a newer segment may reach, as the run carries moves. */
  private readonly moving = new Map<string, string[]>();
  private readonly listed = new Set<string>();
  /** Custom resources a step may move off their own id, with or without readers. */
  readonly selfMoved = new Set<string>();
  private readonly journalOps: readonly (CompletedOperation | FailedOperation)[];
  private readonly restored = new Map<string, string[]>();
  /** The moves the plan holds (loaded from the journal, carried across segments). */
  private readonly moves: RevisionMoves;
  /** What a move may reach, as `movedReaders` closes it: the run's replay of each may differ. */
  private readonly reachedIds = new Set<string>();
  /** A custom resource whose step may answer another id, once behind: an older op of it meets that. */
  private readonly movedBefore = new Set<string>();
  private readonly movingNow = new Set<string>();
  /** This segment's readers, by what they read, until the step that moves it is behind. */
  private readonly pending = new Map<string, string[]>();
  private readonly seedsNow = new Set<string>();
  /** Movers whose step is behind: a revision or id its step answers leaves the record unproven. */
  private readonly unprovenMovers = new Set<string>();
  private readonly unprovenNow = new Set<string>();
  /** Reached custom resources: a moved-off copy a policy retains reads what its record read. */
  private readonly copyLeavers = new Set<string>();

  constructor(
    segments: readonly {
      operations: readonly CompletedOperation[];
      failedOperations?: readonly FailedOperation[];
      previousDependencies?: Record<string, string[]>;
    }[],
    moves: RevisionMoves = new Map()
  ) {
    this.moves = moves;
    this.journalOps = segments.flatMap((s) => [...s.operations, ...(s.failedOperations ?? [])]);
    for (const segment of segments) {
      for (const [id, deps] of Object.entries(segment.previousDependencies ?? {})) {
        this.restored.set(id, [...new Set([...(this.restored.get(id) ?? []), ...deps])]);
      }
    }
  }

  /** A new segment's sweep re-points its readers again. */
  nextSegment(): void {
    this.listed.clear();
    this.settleSteps();
  }

  /** The steps noted so far are behind what the plan shows next (a segment's failed pass). */
  settleSteps(): void {
    for (const id of this.movingNow) this.movedBefore.add(id);
    for (const id of this.unprovenNow) this.unprovenMovers.add(id);
    for (const id of this.pending.keys()) this.reachedIds.add(id);
    this.unprovenNow.clear();
    this.movingNow.clear();
    this.pending.clear();
    this.seedsNow.clear();
  }

  /** `id`'s row is behind: what its step may move now reaches the rows that follow. */
  passed(id: string): void {
    if (this.movingNow.has(id)) this.movedBefore.add(id);
    if (!this.seedsNow.has(id)) return;
    const from = new Set([id]);
    for (let grew = true; grew;) {
      grew = false;
      for (const [reader, upstreams] of this.pending) {
        if (!upstreams.some((u) => from.has(u))) continue;
        this.reachedIds.add(reader);
        this.pending.delete(reader);
        from.add(reader);
        grew = true;
      }
    }
  }

  /** Whether a move the plan cannot pin may change what `id`'s replay meets (#9639). */
  touches(id: string): boolean {
    return this.reachedIds.has(id) || this.movedBefore.has(id);
  }

  /**
   * Notes what these ops' steps may move; returns what they reach, by logical id. `kept`: ops the
   * run's own verdict holds on the deploy's copy, which re-create nothing.
   */
  note(
    ops: readonly (CompletedOperation | FailedOperation)[],
    view: Record<string, ResourceState>,
    kept: ReadonlySet<CompletedOperation | FailedOperation> = new Set(),
    failed = false
  ): Map<string, string[]> {
    // A move the journal carries from an earlier run (loadSegmentMoves) moves what it reaches too.
    const seeds = ops
      .filter(
        (op) =>
          !kept.has(op) && (mayMoveReaders(op, view, failed) || plannedMoveReaches(op, this.moves))
      )
      .map((op) => op.logicalId);
    const reached = movedReaders(seeds, view, this.journalOps, this.restored);
    for (const id of seeds) this.seedsNow.add(id);
    for (const [id, upstreams] of reached) {
      if (!this.reachedIds.has(id)) this.pending.set(id, upstreams);
      const types = [
        view[id]?.resourceType ?? '',
        ...this.journalOps
          .filter((op) => op.logicalId === id)
          .flatMap((op) => [op.resourceType, op.previousState?.resourceType ?? '']),
      ];
      if (types.some(isCustomResourceType)) this.copyLeavers.add(id);
    }
    // A custom resource's write may answer another physical id, which an older op of the same id
    // then meets: it moves the rest of the run even with no reader. Any mover but a replacement,
    // whose reversal the newer-reader check models, leaves its own record unproven there.
    for (const op of ops) {
      if (!seeds.includes(op.logicalId)) continue;
      // As the check itself reads the op: from the journal alone.
      if (
        !isReplacementOp(op as CompletedOperation) &&
        mayMoveReaders(op, {}, 'attemptedProperties' in op)
      ) {
        this.unprovenNow.add(op.logicalId);
      }
      const types = [op.resourceType, op.previousState?.resourceType ?? ''];
      if (types.some(isCustomResourceType) && !reached.has(op.logicalId)) {
        this.moving.set(op.logicalId, [op.logicalId]);
        this.selfMoved.add(op.logicalId);
        this.movingNow.add(op.logicalId);
        this.copyLeavers.add(op.logicalId);
      }
    }
    for (const [id, upstreams] of reached) {
      this.moving.set(id, [...new Set([...(this.moving.get(id) ?? []), ...upstreams])].sort());
    }
    return reached;
  }

  /**
   * Whether a move may change the newer-reader check (newer-readers-preflight.ts), which asks
   * whether a newer resource depends on what this segment changes.
   */
  mayDecideNewerCheck(
    newerIds: ReadonlySet<string>,
    segmentOps: readonly (CompletedOperation | FailedOperation)[]
  ): boolean {
    const touched = (id: string) => this.touches(id);
    // A copy a reached custom resource moves off and a policy keeps is checked with or without newer
    // ids (newer-readers-preflight.ts).
    if ([...this.copyLeavers].some(touched)) return true;
    if (newerIds.size === 0) return false;
    // The check runs before this segment replays, over what newer segments left. A move changes it
    // only through what it reaches, a newer resource (`newerIds` holds the proven ones too) or one of
    // this segment's ops, and through a mover whose record it then cannot prove put back.
    const unproven = (id: string) => touched(id) || this.unprovenMovers.has(id);
    if ([...newerIds].some(unproven) || segmentOps.some((op) => touched(op.logicalId))) return true;
    if (segmentOps.some((op) => plannedMoveReaches(op, this.moves))) return true;
    // A nested revert puts recorded dependencies back once its replay is clean
    // (nested-child-journal.ts), which the plan's records never take.
    return this.restored.size > 0;
  }

  /**
   * A journaled op a move may reach: its replay may then send what its row does not say. `current`:
   * its record, which the run may update instead (a skipped replacement's reader sweep).
   */
  reaches(
    op: CompletedOperation | FailedOperation,
    current?: ResourceState
  ): PlannedReader | undefined {
    const upstreams = this.moving.get(op.logicalId);
    if (upstreams === undefined || this.listed.has(op.logicalId)) return undefined;
    this.listed.add(op.logicalId);
    const replacement =
      op.changeType === 'UPDATE' &&
      (isReplacementOp(op as CompletedOperation) || recreatesDeletedOld(op as FailedOperation));
    return {
      logicalId: op.logicalId,
      resourceType: op.resourceType,
      upstreams,
      ...(replacement && { replacement: true as const }),
      ...((isCustomResourceType(op.resourceType) ||
        isCustomResourceType(op.previousState?.resourceType ?? '') ||
        isCustomResourceType(current?.resourceType ?? '')) && { custom: true as const }),
    };
  }

  /** The resources outside `classified` that `reached` names, each once per segment. */
  readers(
    reached: ReadonlyMap<string, string[]>,
    view: Record<string, ResourceState>,
    classified: ReadonlySet<string>
  ): PlannedReader[] {
    const out: PlannedReader[] = [];
    for (const [id, upstreams] of [...reached].sort(([a], [b]) => a.localeCompare(b))) {
      if (classified.has(id) || this.listed.has(id) || !Object.hasOwn(view, id)) continue;
      this.listed.add(id);
      const type = view[id]!.resourceType;
      out.push({
        logicalId: id,
        resourceType: type,
        upstreams,
        ...(isCustomResourceType(type) && { custom: true as const }),
      });
    }
    return out;
  }
}

/** Rows whose label a re-point replaces: a skip claims nothing is sent, which the move breaks. */
export function repointReplacesLabel(action: string): boolean {
  // `restore-policies` claims no AWS call, which a moved replay would send.
  return (
    action === 'skip-already-done' || action === 'skip-failed-noop' || action === 'restore-policies'
  );
}

/** Rows the run lists only once a live read proves the kept copy's identity. */
const UNPROVEN_ROWS = new WeakSet<SupersededResourceRecord>();

/**
 * What the run will do with an item's copy that its readers still use, through the run's own
 * verdicts (rollback-executor/plan/new-copy-readers.ts). `runtime`: the run decides it from what it
 * meets (an AWS read, a moved-id cleanup's timing, a kept key's owner), so the plan cannot.
 */
export type PlannedHold = 'held' | 'in-use' | 'kept-listed' | 'runtime';

class PredictedHolds extends Map<RollbackPlanItem, PlannedHold> {
  readonly failedReaders = new Set<RollbackPlanItem>();

  // A refused reader decides the label, but changing the walk would change which children are read.
  displayed(item: RollbackPlanItem): PlannedHold | undefined {
    return this.failedReaders.has(item) ? 'kept-listed' : this.get(item);
  }
}

/** The plan assumes every op succeeds; skips and refusals leave a replacement unrestored. */
const SKIPS: ReadonlySet<string> = new Set([
  'unrecoverable-delete',
  'skip-mismatch',
  'skip-absent',
]);

export function predictHolds(args: {
  plan: readonly RollbackPlanItem[];
  view: Record<string, ResourceState>;
  /** The record's `supersededResources`; a new copy the run keeps listed is added, as the run does. */
  listed: SupersededResourceRecord[];
  /** Every journal segment, for the moved-id cleanups that delete a listed copy during the run. */
  journalOps: readonly CompletedOperation[];
  failedOps: readonly FailedOperation[];
  /** `--revert-failed`: a failed update's revert may land, so what its attempt reads is the run's. */
  revertFailed?: boolean;
  orphanLogicalIds: ReadonlySet<string>;
  /** This run's `--orphan` readers across segments (`orphanReaders`). */
  orphanedReaders?: ReadonlyMap<string, ReadonlySet<string>>;
  nested: boolean;
  /** Whether a write of this run came before (a failed-op pass, an earlier segment); set here. */
  wrote?: { value: boolean };
}): PredictedHolds {
  const { plan, listed, orphanLogicalIds, nested } = args;
  // The records as the run leaves them step by step: a restore takes the old record back, a
  // created resource's delete drops it, and a kept copy stays.
  const view: Record<string, ResourceState> = { ...args.view };
  // Every step save of the run drops a listed copy a live record of its type holds again
  // (superseded-resources.ts `supersededAfterRollback`), and the plan drops it at each of its steps.
  const dropHeld = (): void => {
    const host = { supersededResources: [...listed] };
    dropHeldSuperseded(host, view);
    listed.splice(0, listed.length, ...supersededResourcesOf(host));
  };
  dropHeld();
  // A write may answer an id no record shows (a re-create, a provider's own replacement inside an
  // update, an id format AWS changed), and a record of that id may hold a listed copy
  // (superseded-resources.ts `supersededHolderOf`): from the first one, listed readers are the run's.
  const wrote = args.wrote ?? { value: false };
  const ops = plan.map((item) => item.op);
  const restored = restoredRecordsOf(ops);
  const blockers = deleteFirstBlockers(ops, args.failedOps);
  const cleaned = args.journalOps
    .filter(movedIdLeftForCleanup)
    .map((op) => [op.logicalId, op.previousState!.physicalId] as const);
  const orphaned = new Map(args.orphanedReaders ?? []);
  for (const [id, refs] of orphanedReaderRefs(ops, view, orphanLogicalIds)) {
    orphaned.set(id, new Set([...(orphaned.get(id) ?? []), ...refs]));
  }
  const unrestored: Map<string, UnrestoredKind> = orphanedReplacements(ops, view, orphanLogicalIds);
  const runtimeIds = new Set<string>();
  const kept = new Set<string>();
  // Ops the run fails, whose records keep naming what they read (replay-scope.ts `blocking`).
  const failing = new Set<CompletedOperation>();
  const out = new PredictedHolds();
  const attempts = args.failedOps.flatMap((f) => attemptReadsReader(f) ?? []);
  const readersOf = (op: CompletedOperation): NewCopyReaders | 'runtime' => {
    const listedReaders = listedCopyReaders(op.logicalId, listed, view, restored);
    const rows = listed.filter((row) => listedReaders.includes(row.logicalId));
    if (wrote.value && rows.length > 0) return 'runtime';
    // A copy a moved-id cleanup deletes during the run reads the new copy only until then; one
    // a reversal keeps is listed only once AWS proves its identity.
    if (
      rows.some(
        (row) =>
          UNPROVEN_ROWS.has(row) ||
          cleaned.some(([id, pid]) => row.logicalId === id && row.state.physicalId === pid)
      )
    ) {
      return 'runtime';
    }
    if (
      op.resourceType === 'AWS::IAM::User' &&
      listed.some((row) => row.heldForCredentialReaders)
    ) {
      return 'runtime';
    }
    const started = startedCredentialReaders(op, nested);
    const orphanedIds = [...orphaned]
      .filter(([id, refs]) => id !== op.logicalId && refs.has(op.logicalId))
      .map(([id]) => id);
    const keptIds = [...kept].filter(
      (id) => id !== op.logicalId && view[id]?.dependencies?.includes(op.logicalId) === true
    );
    const attempting = [
      ...new Set(
        attempts
          .filter(
            (r) =>
              r.logicalId !== op.logicalId &&
              (r.readsUnknown === true ||
                r.record.dependencies?.includes(op.logicalId) === true ||
                (typeof op.physicalId === 'string' && attemptSpells(r, op.physicalId)))
          )
          .map((r) => r.logicalId)
      ),
    ].sort();
    if (attempting.length > 0 && args.revertFailed === true) return 'runtime';
    return {
      blocking: [],
      settled: [
        ...new Set([...orphanedIds, ...started, ...listedReaders, ...keptIds, ...attempting]),
      ].sort(),
      settledAttempting: attempting,
      settledOrphaned: orphanedIds,
      settledStarted: started,
      settledListed: listedReaders,
      settledKept: keptIds,
      recordSuperseded: () => undefined,
    };
  };
  // Only the label uses these copies. Adding them to the walk would change nested stack reads.
  const keptForFailure: SupersededResourceRecord[] = [];
  const deletes = new Map<number, Array<{ item: RollbackPlanItem; state: ResourceState }>>();
  const hasFailedReader = (target: string, split: boolean): boolean =>
    [...failing].some((op) => {
      if (op.logicalId === target) return false;
      // Only a split delete checks both records of a failed revert (replay-completed.ts).
      if (split) return revertReferences(op, view).has(target);
      return view[op.logicalId]?.dependencies?.includes(target) === true;
    });
  const labelDelete = (item: RollbackPlanItem, state: ResourceState): void => {
    const id = item.op.logicalId;
    if (
      !hasFailedReader(id, item.deleteNewAfter !== undefined) &&
      listedCopyReaders(id, keptForFailure, view, restored).length === 0
    )
      return;
    out.failedReaders.add(item);
    keptForFailure.push({ logicalId: id, supersededAt: 0, state });
  };
  for (const [index, item] of plan.entries()) {
    const { op, action } = item;
    const current = view[op.logicalId];
    let hold: PlannedHold | undefined;
    const deps = op.previousState?.dependencies ?? [];
    const behind =
      action === 'revert' || action.startsWith('reverse-replacement')
        ? heldBehind(op.previousState, op.logicalId, unrestored)
        : undefined;
    if (
      deps.some((d: unknown) => typeof d === 'string' && runtimeIds.has(d)) &&
      behind === undefined
    ) {
      hold = 'runtime';
    } else if (behind !== undefined) {
      hold = behind.failed.length > 0 ? 'in-use' : 'held';
    } else if (current !== undefined) {
      const readers = readersOf(op);
      if (readers === 'runtime') {
        if (action.startsWith('reverse-replacement') || action.startsWith('delete'))
          hold = 'runtime';
      } else if (action === 'reverse-replacement') {
        // An old copy that may survive is read from AWS first, and may be re-adopted.
        if (op.oldResourceMaySurvive !== undefined) hold = 'runtime';
        else {
          const order = reversalOrder(op, current, readers, blockers.get(op));
          const verdict = reversalVerdict(readers, current, order.deletedFirst);
          const retained = rollbackRetainsNewResource(current);
          const canList = !order.deletedFirst && canRecordSuperseded(current, {});
          const refused = !retained && !canList && hasFailedReader(op.logicalId, false);
          if (!retained && canList && verdict.kind === 'proceed') {
            // A split reversal prints once, but a reader can fail between re-creation and delete.
            if (item.deleteNewAfter !== undefined) {
              const at = item.deleteNewAfter;
              deletes.set(at, [...(deletes.get(at) ?? []), { item, state: current }]);
            } else labelDelete(item, current);
          }
          hold = refused
            ? 'in-use'
            : verdict.kind === 'proceed'
              ? verdict.keptListed
                ? // The run asks again after its re-create (replay-reverse-replacement/finish.ts).
                  'runtime'
                : undefined
              : verdict.kind;
        }
      } else if (action === 'reverse-replacement-readopt') {
        const verdict = readoptVerdict(readers, current);
        hold =
          verdict.kind === 'proceed'
            ? verdict.keptListed
              ? 'kept-listed'
              : undefined
            : verdict.kind;
      } else if (op.changeType === 'CREATE' && action.startsWith('delete')) {
        const verdict = createdDeleteVerdict(readers);
        if (verdict.kind !== 'proceed') hold = verdict.kind;
      }
    }
    if (hold !== undefined) out.set(item, hold);
    // replay-completed.ts: a kept created resource and a held reversal both keep what they read.
    if (hold === 'held') kept.add(op.logicalId);
    if (hold === 'in-use' || action.startsWith('refuse-')) failing.add(op);
    if (hold === undefined || hold === 'kept-listed' || hold === 'runtime') {
      if (op.changeType === 'CREATE' && action.startsWith('delete')) delete view[op.logicalId];
      else if (
        (action === 'revert' || action.startsWith('reverse-replacement')) &&
        op.previousState !== undefined
      ) {
        view[op.logicalId] = op.previousState;
      }
    }
    if (hold === 'kept-listed' && current !== undefined) {
      const row = { logicalId: op.logicalId, supersededAt: 0, state: current };
      // replaced-survivor.ts `keptCopyIdentity`: such a copy is listed only if AWS answers.
      if (SURVIVOR_LIVE_READ_TYPES[current.resourceType] !== undefined) UNPROVEN_ROWS.add(row);
      listed.push(row);
    }
    if (isReplacementOp(op)) {
      if (hold === 'runtime') runtimeIds.add(op.logicalId);
      else if (hold === 'held' || SKIPS.has(action)) unrestored.set(op.logicalId, 'left');
      else if (hold === 'in-use' || action.startsWith('refuse-'))
        unrestored.set(op.logicalId, 'failed');
    }
    if (!NO_WRITE.has(action)) wrote.value = true;
    dropHeld();
    for (const split of deletes.get(index + 1) ?? []) {
      labelDelete(split.item, split.state);
    }
  }
  return out;
}

/**
 * Steps that cannot write to AWS an id a listed copy may share: they delete, orphan, skip or refuse.
 * Every other step may, whatever its hold: its own write, the readers outside the journal it
 * re-points (replay-completed.ts `repointReaders` / `sweepReaders`), or the AppSync resolvers it
 * re-creates (replay-lost-resolvers.ts).
 */
const NO_WRITE: ReadonlySet<RollbackPlanItem['action']> = new Set([
  'delete',
  'delete-with-final-snapshot',
  'orphan-retain',
  'orphan-flag',
  'skip-mismatch',
  'skip-absent',
  'refuse-replacement-routing',
  'refuse-stale-update',
  'unrecoverable-delete',
]);

/**
 * Whether a failed-op pass may write before the completed ops: anything but a failed CREATE's delete
 * or orphan, since a skip still sweeps the readers of what it moved (replay-failed-skips.ts).
 */
export function writesUnknownIds(plan: readonly FailedOpPlanItem[]): boolean {
  return plan.some(
    (item) => !item.action.startsWith('delete-failed-') && !item.action.startsWith('orphan-failed-')
  );
}
