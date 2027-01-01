// Test-only stand-in: main's plan, from `git show bb3d946b40:src/cli/commands/rollback/preview-holds.ts`, imports re-pointed.
import type { ResourceState, SupersededResourceRecord } from '../../../../src/types/state.js';
import type { CompletedOperation } from '../../../../src/deployment/rollback-executor/types.js';
import type { NewCopyReaders } from '../../../../src/deployment/rollback-executor/replay-scope.js';
import {
  createdDeleteVerdict,
  readoptVerdict,
  restoredRecordsOf,
  reversalOrder,
  reversalVerdict,
} from '../../../../src/deployment/rollback-executor/plan/new-copy-readers.js';
import {
  deleteFirstBlockers,
  isReplacementOp,
  movedIdLeftForCleanup,
  orphanedReaderRefs,
} from '../../../../src/deployment/rollback-executor/plan.js';
import {
  heldBehind,
  orphanedReplacements,
  type UnrestoredKind,
} from '../../../../src/deployment/rollback-executor/unrestored-replacements.js';
import { listedCopyReaders } from '../../../../src/deployment/rollback-executor/listed-copy-readers.js';
import {
  dropHeldSuperseded,
  supersededResourcesOf,
} from '../../../../src/deployment/superseded-resources.js';
import { startedCredentialReaders } from '../../../../src/deployment/credential-rotation-marks.js';
import { SURVIVOR_LIVE_READ_TYPES } from '../../../../src/deployment/rollback-executor/replaced-survivor.js';

import type { FailedOperation } from '../../../../src/deployment/rollback-executor/types.js';
import {
  attemptReadsReader,
  attemptSpells,
} from '../../../../src/deployment/rollback-executor/attempt-reads.js';
import type { FailedOpPlanItem, RollbackPlanItem } from '../../../../src/deployment/rollback-executor.js';

/** Rows the run lists only once a live read proves the kept copy's identity. */
const UNPROVEN_ROWS = new WeakSet<SupersededResourceRecord>();

/**
 * What the run will do with an item's copy that its readers still use, through the run's own
 * verdicts (rollback-executor/plan/new-copy-readers.ts). `runtime`: the run decides it from what it
 * meets (an AWS read, a moved-id cleanup's timing, a kept key's owner), so the plan cannot.
 */
export type PlannedHold = 'held' | 'in-use' | 'kept-listed' | 'runtime';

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
}): Map<RollbackPlanItem, PlannedHold> {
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
  const out = new Map<RollbackPlanItem, PlannedHold>();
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
  for (const item of plan) {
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
          hold =
            verdict.kind === 'proceed'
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
