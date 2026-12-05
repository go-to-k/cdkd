/**
 * The rollback replay's outcomes, one row each (go-to-k/cdkd#7313).
 *
 * A row is an action the replay can decide for a journaled op
 * (`RollbackActionKind` for a completed op, `FailedOpActionKind` for a failed
 * one, both in `src/deployment/rollback-executor/types.ts`), plus the
 * outcomes any arm can end in ({@link CROSS_OUTCOMES}). Each says, for each of
 * the three replays that meet a journal ({@link Caller}), what it leaves in
 * the stack's record and what it does with the journal. The three select
 * different failed ops: the automatic rollback (`performRollback`) only
 * journaled orphans, never-swapped replacements and delete-first re-creates;
 * a plain `cdkd rollback` the same (`failedOpsToReplay`); `--revert-failed`
 * all of them.
 *
 * `tests/unit/deployment/rollback-outcome-invariant.test.ts` runs every row
 * against a fake AWS and asserts the row: the journal decisions, whether the
 * record matches AWS, and that a record that does not match never loses its
 * journal except for a reason the row declares ({@link OutcomeRow.dropOverMismatch}).
 * `scripts/gen-rollback-outcomes.ts --check` fails CI when an action kind or a
 * result field has no row, a row names nothing, or the rendered table is stale.
 */

import type { PerformRollbackResult } from '../src/deployment/deploy-engine/rollback/perform.ts';
import type {
  FailedOpActionKind,
  FailedOpReplayResult,
  RollbackActionKind,
} from '../src/deployment/rollback-executor/types.ts';

/**
 * Every field of a replay result, and what the callers do with it: a result
 * field is how an outcome reaches the journal decision, so a new one needs a
 * line here (the typecheck and `--check` both fail without one).
 */
export const RESULT_FIELDS: Record<keyof FailedOpReplayResult | keyof PerformRollbackResult, string> = {
  failures: 'a replay call threw: every caller keeps the whole segment',
  warnings: 'a skip or a survivor warning: maps to exit 2; keeps nothing on its own',
  skipped:
    'ops left as the failed deploy left them: the automatic rollback keeps the whole segment; `cdkd rollback` pops it after the warning',
  interrupted: 'a Ctrl-C stopped the replay: every caller keeps the whole segment',
  orphaned: 'resources left in AWS under DeletionPolicy Retain: every caller saves them on `StackState.orphans`',
  rolledBackCreates: "CREATEs taken back: the caller retires each logical id's name generation",
  regeneratedSecrets: 'secrets whose revert regenerated their value: later failed-op reverts read the new value',
  revisionMoves: "revision types whose revert registered a new revision: the save moves the stack's recorded outputs",
  newCopyOf:
    "each replayed replacement orphan's verdict: a re-create replayed in a later pass (inside the completed replay) reads it, so it waits for or skips a new copy still holding the name",
  movedUpstreams:
    'failed-op re-creates of a deleted old copy that moved its id: the reader sweep re-points their readers; `cdkd rollback` keeps each such op on a kept segment so a re-run rebuilds the move',
  remainingFailedOps:
    'failed ops still pending: a failure or interrupt keeps them on the segment; after a clean automatic rollback the ones AWS still holds are re-written as a failed-only segment; a clean `cdkd rollback` pops them with the segment',
  leftInPlace: 'proven-orphan deletes that left part of what they wrote: handled, counted in warnings',
  skippedOps: 'the failed ops counted in `skipped`: handled, out of the journal',
  deletedOutsideOps:
    'the skipped ops AWS reports gone: the skip already printed the remedy (the automatic rollback warns from its own read instead)',
  superseded:
    "the automatic rollback's renamed reversals whose new copy is still to delete: saved on `StackState.supersededResources`",
  settledNested: "the nested rows the automatic rollback's replay settled: their child journals are dropped with the parent's",
};


/**
 * What a caller does with the journal after its replay: `drop` it (pop the
 * segment), `keep` the whole segment, or (the automatic rollback after a
 * clean replay) keep only the failed ops it did not settle, as a failed-only
 * segment for `cdkd rollback --revert-failed`.
 */
export type JournalDecision = 'drop' | 'keep' | 'keep-failed';

/**
 * The three replays a journal meets: the automatic rollback
 * (`performRollback`), a plain `cdkd rollback`, and `cdkd rollback
 * --revert-failed`. They select different failed ops to replay.
 */
export type Caller = 'auto' | 'cli' | 'cliRevertFailed';
export const CALLERS: readonly Caller[] = ['auto', 'cli', 'cliRevertFailed'];

/** The outcomes any arm can end in, beside the classified actions. */
export const CROSS_OUTCOMES = [
  'thrown',
  'thrown-failed-op',
  'deleted-outside',
  'held-by-another',
  'interrupted',
] as const;
export type CrossOutcome = (typeof CROSS_OUTCOMES)[number];

export type OutcomeKey = RollbackActionKind | FailedOpActionKind | CrossOutcome;

/** One caller's result: its journal decision, and whether the record then matches AWS. */
export interface CallerOutcome {
  decision: JournalDecision;
  /** Every record names a resource AWS holds with the properties AWS reports, and every resource AWS holds is named. */
  recordMatchesAws: boolean;
}

/**
 * `warned-gone` -- the automatic rollback read the failed op's resource as gone
 * (deleted outside cdkd, go-to-k/cdkd#6106), warned, and dropped it.
 */
export type DropReason = 'recorded-skip' | 'left-as-is' | 'warned-gone';

export interface OutcomeRow {
  /** Which replay meets it. */
  pipeline: 'completed' | 'failed' | 'any';
  /** What the failed deploy left that leads here. */
  forward: string;
  /** What the replay sends to AWS and does to the record. */
  replay: string;
  callers: Record<Caller, CallerOutcome>;
  /**
   * Why a caller may drop the journal over a record that does not match AWS:
   * `recorded-skip` -- it recorded a `ROLLBACK_RESOURCE_SKIPPED` event and a
   * warning (exit 2); `left-as-is` -- plain `cdkd rollback` did not replay the
   * failed op and its preview named it `(left as-is) ... pass
   * --revert-failed`. Any other drop over a mismatch fails the invariant.
   */
  dropOverMismatch?: Partial<Record<Caller, DropReason>>;
}

export const ROLLBACK_OUTCOMES: Record<OutcomeKey, OutcomeRow> = {
  'delete': {
    pipeline: 'completed',
    forward: 'completed CREATE',
    replay:
      'deletes the resource; drops the record. Kept instead while a resource whose revert failed still uses it: the op fails and the journal stays when a re-run can revert that resource (go-to-k/cdkd#7736); a warned keep, recorded, when that resource is a settled skip (a later attempt\'s record, or a revert refused for good over a copy lost before the deploy, go-to-k/cdkd#7747)',
    callers: {
      auto: { decision: 'drop', recordMatchesAws: true },
      cli: { decision: 'drop', recordMatchesAws: true },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: true },
    },
  },
  'delete-with-final-snapshot': {
    pipeline: 'completed',
    forward: 'completed CREATE under DeletionPolicy Snapshot',
    replay: 'takes the final snapshot (unless skipped), deletes the resource; drops the record',
    callers: {
      auto: { decision: 'drop', recordMatchesAws: true },
      cli: { decision: 'drop', recordMatchesAws: true },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: true },
    },
  },
  'orphan-retain': {
    pipeline: 'completed',
    forward: 'completed CREATE under DeletionPolicy Retain',
    replay: 'leaves the resource; drops the record and returns an orphan record the caller saves',
    callers: {
      auto: { decision: 'drop', recordMatchesAws: true },
      cli: { decision: 'drop', recordMatchesAws: true },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: true },
    },
  },
  'orphan-flag': {
    pipeline: 'completed',
    forward: 'any op named by `cdkd rollback --orphan`',
    replay: 'leaves the resource; drops the record (the user asked it to leave management)',
    callers: {
      auto: { decision: 'drop', recordMatchesAws: true },
      cli: { decision: 'drop', recordMatchesAws: true },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: true },
    },
  },
  'revert': {
    pipeline: 'completed',
    forward: 'completed in-place UPDATE',
    replay:
      'updates the resource back to the previous properties; restores the previous record. A revert AWS refuses for good because its previous properties name a copy no record holds (lost before the deploy) is settled as a recorded skip (warned, names `cdkd deploy`): the record stays as the deploy left it (go-to-k/cdkd#7747)',
    callers: {
      auto: { decision: 'drop', recordMatchesAws: true },
      cli: { decision: 'drop', recordMatchesAws: true },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: true },
    },
  },
  'restore-policies': {
    pipeline: 'completed',
    forward: 'completed UPDATE that changed only DeletionPolicy / UpdateReplacePolicy',
    replay: 'sends nothing; restores the previous policies on the record',
    callers: {
      auto: { decision: 'drop', recordMatchesAws: true },
      cli: { decision: 'drop', recordMatchesAws: true },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: true },
    },
  },
  'reverse-replacement': {
    pipeline: 'completed',
    forward: 'completed replacement (old resource deleted)',
    replay: 're-creates the old resource, deletes the new one; records the re-created resource',
    callers: {
      auto: { decision: 'drop', recordMatchesAws: true },
      cli: { decision: 'drop', recordMatchesAws: true },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: true },
    },
  },
  'reverse-replacement-readopt': {
    pipeline: 'completed',
    forward: 'completed replacement that retained the old copy',
    replay: 'deletes the new resource; points the record back at the retained old one',
    callers: {
      auto: { decision: 'drop', recordMatchesAws: true },
      cli: { decision: 'drop', recordMatchesAws: true },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: true },
    },
  },
  'skip-already-done': {
    pipeline: 'completed',
    forward: 'op a previous replay (or a manual fix) already reverted',
    replay: 'sends nothing; leaves the record',
    callers: {
      auto: { decision: 'drop', recordMatchesAws: true },
      cli: { decision: 'drop', recordMatchesAws: true },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: true },
    },
  },
  'skip-mismatch': {
    pipeline: 'completed',
    forward: 'CREATE whose record now names another physical id (a later attempt\'s)',
    replay: 'sends nothing; leaves the record; the op\'s own resource is not proven gone',
    callers: {
      auto: { decision: 'keep', recordMatchesAws: false },
      cli: { decision: 'drop', recordMatchesAws: false },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: false },
    },
    dropOverMismatch: { cli: 'recorded-skip', cliRevertFailed: 'recorded-skip' },
  },
  'skip-absent': {
    pipeline: 'completed',
    forward: 'UPDATE whose record is no longer in state',
    replay: 'sends nothing; the updated resource stays as the forward left it, unrecorded',
    callers: {
      auto: { decision: 'keep', recordMatchesAws: false },
      cli: { decision: 'drop', recordMatchesAws: false },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: false },
    },
    dropOverMismatch: { cli: 'recorded-skip', cliRevertFailed: 'recorded-skip' },
  },
  'refuse-replacement-routing': {
    pipeline: 'completed',
    forward: 'completed replacement whose old type cannot be routed',
    replay: 'refuses (counted as a failure); leaves the record',
    callers: {
      auto: { decision: 'keep', recordMatchesAws: true },
      cli: { decision: 'keep', recordMatchesAws: true },
      cliRevertFailed: { decision: 'keep', recordMatchesAws: true },
    },
  },
  'unrecoverable-delete': {
    pipeline: 'completed',
    forward: 'completed DELETE',
    replay: 'sends nothing (a deleted resource cannot be restored); records the skip',
    callers: {
      auto: { decision: 'keep', recordMatchesAws: true },
      cli: { decision: 'drop', recordMatchesAws: true },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: true },
    },
  },
  'revert-failed-update': {
    pipeline: 'failed',
    forward: 'failed UPDATE, partly applied',
    replay: 'updates the resource to the previous properties; restores the previous record',
    callers: {
      auto: { decision: 'keep-failed', recordMatchesAws: false },
      cli: { decision: 'drop', recordMatchesAws: false },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: true },
    },
    dropOverMismatch: { cli: 'left-as-is' },
  },
  'delete-failed-create': {
    pipeline: 'failed',
    forward: 'failed CREATE that left a recorded resource',
    replay: 'deletes the resource; drops its own record',
    callers: {
      auto: { decision: 'keep-failed', recordMatchesAws: true },
      cli: { decision: 'drop', recordMatchesAws: true },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: true },
    },
  },
  'delete-failed-create-with-final-snapshot': {
    pipeline: 'failed',
    forward: 'failed CREATE that left a recorded resource, under DeletionPolicy Snapshot',
    replay: 'takes the final snapshot (unless skipped), deletes the resource; drops its own record',
    callers: {
      auto: { decision: 'keep-failed', recordMatchesAws: true },
      cli: { decision: 'drop', recordMatchesAws: true },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: true },
    },
  },
  'orphan-failed-create-retain': {
    pipeline: 'failed',
    forward: 'failed CREATE that left a recorded resource, under DeletionPolicy Retain',
    replay: 'leaves the resource; drops its own record and returns an orphan record',
    callers: {
      auto: { decision: 'keep-failed', recordMatchesAws: true },
      cli: { decision: 'drop', recordMatchesAws: true },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: true },
    },
  },
  'skip-failed-unknown': {
    pipeline: 'failed',
    forward: 'failed CREATE that recorded no physical id (not applied, as far as cdkd knows)',
    replay: 'sends nothing; records the skip',
    callers: {
      auto: { decision: 'keep-failed', recordMatchesAws: false },
      cli: { decision: 'drop', recordMatchesAws: false },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: false },
    },
    dropOverMismatch: { cli: 'left-as-is', cliRevertFailed: 'recorded-skip' },
  },
  'skip-failed-noop': {
    pipeline: 'failed',
    forward: 'failed DELETE (the resource is still in place), or an op already handled',
    replay: 'sends nothing; leaves the record',
    callers: {
      auto: { decision: 'keep-failed', recordMatchesAws: true },
      cli: { decision: 'drop', recordMatchesAws: true },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: true },
    },
  },
  'skip-failed-replaced-deleted': {
    pipeline: 'failed',
    forward: 'failed delete-first replacement journaled without `oldDeletedBeforeCreate` (only its stamp or orphan says the old resource is gone)',
    replay: 'sends nothing; records the skip',
    callers: {
      auto: { decision: 'keep-failed', recordMatchesAws: false },
      cli: { decision: 'drop', recordMatchesAws: false },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: false },
    },
    dropOverMismatch: { cli: 'left-as-is', cliRevertFailed: 'recorded-skip' },
  },
  'recreate-failed-replaced-deleted': {
    pipeline: 'failed',
    forward: 'failed replacement that deleted the old resource first (`oldDeletedBeforeCreate`), of any type: a CloudFormation delete-first type, or `--replace` for a custom name (#7340)',
    replay: 're-creates the old resource; records it',
    callers: {
      auto: { decision: 'drop', recordMatchesAws: true },
      cli: { decision: 'drop', recordMatchesAws: true },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: true },
    },
  },
  'skip-failed-superseded': {
    pipeline: 'failed',
    forward: 'failed CREATE whose proven orphan later activity may own',
    replay: 'sends nothing (nothing deleted); records the skip',
    callers: {
      auto: { decision: 'keep', recordMatchesAws: false },
      cli: { decision: 'drop', recordMatchesAws: false },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: false },
    },
    dropOverMismatch: { cli: 'recorded-skip', cliRevertFailed: 'recorded-skip' },
  },
  'skip-failed-mismatch': {
    pipeline: 'failed',
    forward:
      'failed CREATE whose recorded physical id the record no longer names, or failed delete-first replacement UPDATE whose record names another copy than the old one re-created (go-to-k/cdkd#7726)',
    replay: 'sends nothing (nothing deleted); records the skip',
    callers: {
      auto: { decision: 'keep-failed', recordMatchesAws: false },
      cli: { decision: 'drop', recordMatchesAws: false },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: false },
    },
    dropOverMismatch: { cli: 'left-as-is', cliRevertFailed: 'recorded-skip' },
  },
  'skip-failed-absent': {
    pipeline: 'failed',
    forward: 'failed UPDATE with no previous state, or no record',
    replay: 'sends nothing; records the skip',
    callers: {
      auto: { decision: 'keep-failed', recordMatchesAws: false },
      cli: { decision: 'drop', recordMatchesAws: false },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: false },
    },
    dropOverMismatch: { cli: 'left-as-is', cliRevertFailed: 'recorded-skip' },
  },
  'skip-failed-type-change': {
    pipeline: 'failed',
    forward: 'failed UPDATE that changed the Type (no in-place revert exists)',
    replay: 'sends nothing; records the skip',
    callers: {
      auto: { decision: 'keep-failed', recordMatchesAws: false },
      cli: { decision: 'drop', recordMatchesAws: false },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: false },
    },
    dropOverMismatch: { cli: 'left-as-is', cliRevertFailed: 'recorded-skip' },
  },
  'thrown': {
    pipeline: 'any',
    forward: 'any op whose replay call AWS refuses',
    replay: 'counts a failure; leaves the record as it was',
    callers: {
      auto: { decision: 'keep', recordMatchesAws: true },
      cli: { decision: 'keep', recordMatchesAws: true },
      cliRevertFailed: { decision: 'keep', recordMatchesAws: true },
    },
  },
  'thrown-failed-op': {
    pipeline: 'any',
    forward: 'a failed op whose revert call AWS refuses',
    replay: 'counts a failure; the op stays pending, its record as it was',
    callers: {
      auto: { decision: 'keep-failed', recordMatchesAws: false },
      cli: { decision: 'drop', recordMatchesAws: false },
      cliRevertFailed: { decision: 'keep', recordMatchesAws: false },
    },
    dropOverMismatch: { cli: 'left-as-is' },
  },
  'deleted-outside': {
    pipeline: 'any',
    forward: 'a failed UPDATE whose resource AWS reports gone (deleted outside cdkd)',
    replay: 'sends nothing; records the skip, naming the resource deleted outside cdkd',
    callers: {
      auto: { decision: 'drop', recordMatchesAws: false },
      cli: { decision: 'drop', recordMatchesAws: false },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: false },
    },
    dropOverMismatch: { auto: 'warned-gone', cli: 'left-as-is', cliRevertFailed: 'recorded-skip' },
  },
  'held-by-another': {
    pipeline: 'any',
    forward: 'a completed CREATE whose resource the same stack under another state prefix holds',
    replay: 'the automatic rollback keeps the resource and records the skip; `cdkd rollback` asks no cross-prefix holder',
    callers: {
      auto: { decision: 'keep', recordMatchesAws: true },
      cli: { decision: 'drop', recordMatchesAws: true },
      cliRevertFailed: { decision: 'drop', recordMatchesAws: true },
    },
  },
  'interrupted': {
    pipeline: 'any',
    forward: 'ops the replay had not reached when interrupted (Ctrl-C)',
    replay: 'stops; every unreached op stays pending, its record as the forward left it',
    callers: {
      auto: { decision: 'keep', recordMatchesAws: true },
      cli: { decision: 'keep', recordMatchesAws: true },
      cliRevertFailed: { decision: 'keep', recordMatchesAws: true },
    },
  },
};
