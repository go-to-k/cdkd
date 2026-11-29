/**
 * The rollback replay's outcomes, one row each (go-to-k/cdkd#7313).
 *
 * A row is an action the replay can decide for a journaled op
 * (`RollbackActionKind` for a completed op, `FailedOpActionKind` for a failed
 * one, both in `src/deployment/rollback-executor/types.ts`), plus the two
 * outcomes any arm can end in (`thrown`, `interrupted`). Each says what the
 * replay leaves in the stack's record and what the two callers then do with
 * the journal:
 *
 * - `auto` -- the automatic rollback (`deploy-engine/execute/rollback-after-failure.ts`)
 *   drops the journal only on no failure, no skip and no interrupt, and keeps
 *   every failed op left in `remainingFailedOps`.
 * - `cli`  -- `cdkd rollback` (`cli/commands/rollback/replay.ts`) pops the
 *   segment on no failure and no interrupt (a skip pops after its warning),
 *   and keeps a failed op only while it is in `remainingFailedOps`.
 *
 * `tests/unit/deployment/rollback-outcome-invariant.test.ts` runs every row
 * against a fake AWS and asserts the row: the journal decisions, whether the
 * record matches AWS, and that a record that does not match never loses its
 * journal (or, for `cdkd rollback`, loses it only after a recorded skip).
 * `scripts/gen-rollback-outcomes.ts --check` fails CI when an action kind has
 * no row, a row names no action kind, or the rendered table is stale.
 */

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
export const RESULT_FIELDS: Record<keyof FailedOpReplayResult, string> = {
  failures: 'a replay call threw: both callers keep the journal',
  warnings: 'a skip or a survivor warning: maps to exit 2; keeps nothing on its own',
  skipped:
    'ops left as the failed deploy left them: the automatic rollback keeps the journal, `cdkd rollback` pops after the warning',
  interrupted: 'a Ctrl-C stopped the replay: both callers keep the journal',
  orphaned: 'resources left in AWS under DeletionPolicy Retain: both callers save them on `StackState.orphans`',
  rolledBackCreates: "CREATEs taken back: the caller retires each logical id's name generation",
  regeneratedSecrets: 'secrets whose revert regenerated their value: later failed-op reverts read the new value',
  revisionMoves: "revision types whose revert registered a new revision: the save moves the stack's recorded outputs",
  remainingFailedOps: 'failed ops still pending: both callers keep them on the segment',
  leftInPlace: 'proven-orphan deletes that left part of what they wrote: handled, counted in warnings',
  skippedOps: 'the failed ops counted in `skipped`: handled, out of the journal',
  deletedOutsideOps: 'the skipped ops AWS reports gone: the skip already printed the remedy',
};

export type JournalDecision = 'keep' | 'drop';

/** The outcomes any arm can end in, beside the classified actions. */
export type CrossOutcome = 'thrown' | 'interrupted';

export type OutcomeKey = RollbackActionKind | FailedOpActionKind | CrossOutcome;

export interface OutcomeRow {
  /** Which replay meets it. */
  pipeline: 'completed' | 'failed' | 'any';
  /** What the failed deploy left that leads here. */
  forward: string;
  /** What the replay sends to AWS and does to the record. */
  replay: string;
  /** After the replay, the record agrees with AWS (or is absent, the resource gone). */
  recordMatchesAws: boolean;
  journal: { auto: JournalDecision; cli: JournalDecision };
  /**
   * `cdkd rollback` drops the journal over a record that does not match AWS,
   * after a `ROLLBACK_RESOURCE_SKIPPED` event and a warning (exit 2): the
   * user ran the command and is told what was left.
   */
  cliDropsAfterWarning?: true;
}

export const ROLLBACK_OUTCOMES: Record<OutcomeKey, OutcomeRow> = {
  // ---- completed ops (`replay-completed.ts`) ----
  delete: {
    pipeline: 'completed',
    forward: 'completed CREATE',
    replay: 'deletes the resource; drops the record',
    recordMatchesAws: true,
    journal: { auto: 'drop', cli: 'drop' },
  },
  'delete-with-final-snapshot': {
    pipeline: 'completed',
    forward: 'completed CREATE under DeletionPolicy Snapshot',
    replay: 'takes the final snapshot (unless skipped), deletes the resource; drops the record',
    recordMatchesAws: true,
    journal: { auto: 'drop', cli: 'drop' },
  },
  'orphan-retain': {
    pipeline: 'completed',
    forward: 'completed CREATE under DeletionPolicy Retain',
    replay: 'leaves the resource; drops the record and returns an orphan record the caller saves',
    recordMatchesAws: true,
    journal: { auto: 'drop', cli: 'drop' },
  },
  'orphan-flag': {
    pipeline: 'completed',
    forward: 'any op named by `cdkd rollback --orphan`',
    replay: 'leaves the resource; drops the record (the user asked it to leave management)',
    recordMatchesAws: true,
    journal: { auto: 'drop', cli: 'drop' },
  },
  revert: {
    pipeline: 'completed',
    forward: 'completed in-place UPDATE',
    replay: 'updates the resource back to the previous properties; restores the previous record',
    recordMatchesAws: true,
    journal: { auto: 'drop', cli: 'drop' },
  },
  'restore-policies': {
    pipeline: 'completed',
    forward: 'completed UPDATE that changed only DeletionPolicy / UpdateReplacePolicy',
    replay: 'sends nothing; restores the previous policies on the record',
    recordMatchesAws: true,
    journal: { auto: 'drop', cli: 'drop' },
  },
  'reverse-replacement': {
    pipeline: 'completed',
    forward: 'completed replacement (old resource deleted)',
    replay: 're-creates the old resource, deletes the new one; records the re-created resource',
    recordMatchesAws: true,
    journal: { auto: 'drop', cli: 'drop' },
  },
  'reverse-replacement-readopt': {
    pipeline: 'completed',
    forward: 'completed replacement that retained the old copy',
    replay: 'deletes the new resource; points the record back at the retained old one',
    recordMatchesAws: true,
    journal: { auto: 'drop', cli: 'drop' },
  },
  'skip-already-done': {
    pipeline: 'completed',
    forward: 'op a previous replay (or a manual fix) already reverted',
    replay: 'sends nothing; leaves the record',
    recordMatchesAws: true,
    journal: { auto: 'drop', cli: 'drop' },
  },
  'skip-mismatch': {
    pipeline: 'completed',
    forward: "CREATE whose record now names another physical id (a later attempt's)",
    replay: "sends nothing; leaves the record; the op's own resource is not proven gone",
    recordMatchesAws: false,
    journal: { auto: 'keep', cli: 'drop' },
    cliDropsAfterWarning: true,
  },
  'skip-absent': {
    pipeline: 'completed',
    forward: 'UPDATE whose record is no longer in state',
    replay: 'sends nothing; the updated resource stays as the forward left it, unrecorded',
    recordMatchesAws: false,
    journal: { auto: 'keep', cli: 'drop' },
    cliDropsAfterWarning: true,
  },
  'refuse-replacement-routing': {
    pipeline: 'completed',
    forward: 'completed replacement whose old type cannot be routed',
    replay: 'refuses (counted as a failure); leaves the record',
    recordMatchesAws: true,
    journal: { auto: 'keep', cli: 'keep' },
  },
  'unrecoverable-delete': {
    pipeline: 'completed',
    forward: 'completed DELETE',
    replay: 'sends nothing (a deleted resource cannot be restored); records the skip',
    recordMatchesAws: true,
    journal: { auto: 'keep', cli: 'drop' },
  },

  // ---- failed ops (`replay-failed.ts`) ----
  'revert-failed-update': {
    pipeline: 'failed',
    forward: 'failed UPDATE, partly applied',
    replay: 'updates the resource to the previous properties; restores the previous record',
    recordMatchesAws: true,
    journal: { auto: 'drop', cli: 'drop' },
  },
  'delete-failed-create': {
    pipeline: 'failed',
    forward: 'failed CREATE that left a recorded resource',
    replay: 'deletes the resource; drops its own record',
    recordMatchesAws: true,
    journal: { auto: 'drop', cli: 'drop' },
  },
  'delete-failed-create-with-final-snapshot': {
    pipeline: 'failed',
    forward: 'failed CREATE that left a recorded resource, under DeletionPolicy Snapshot',
    replay: 'takes the final snapshot (unless skipped), deletes the resource; drops its own record',
    recordMatchesAws: true,
    journal: { auto: 'drop', cli: 'drop' },
  },
  'orphan-failed-create-retain': {
    pipeline: 'failed',
    forward: 'failed CREATE that left a recorded resource, under DeletionPolicy Retain',
    replay: 'leaves the resource; drops its own record and returns an orphan record',
    recordMatchesAws: true,
    journal: { auto: 'drop', cli: 'drop' },
  },
  'skip-failed-unknown': {
    pipeline: 'failed',
    forward: 'failed CREATE that recorded no physical id (not applied, as far as cdkd knows)',
    replay: 'sends nothing; records the skip',
    recordMatchesAws: true,
    journal: { auto: 'keep', cli: 'drop' },
  },
  'skip-failed-noop': {
    pipeline: 'failed',
    forward: 'failed DELETE (the resource is still in place), or an op already handled',
    replay: 'sends nothing; leaves the record',
    recordMatchesAws: true,
    journal: { auto: 'drop', cli: 'drop' },
  },
  'skip-failed-replaced-deleted': {
    pipeline: 'failed',
    forward: 'failed delete-first replacement: the old resource is gone, the new one never came up',
    replay: 'sends nothing; records the skip',
    recordMatchesAws: false,
    journal: { auto: 'keep', cli: 'drop' },
    cliDropsAfterWarning: true,
  },
  'recreate-failed-replaced-deleted': {
    pipeline: 'failed',
    forward: 'failed delete-first replacement of a type CloudFormation replaces delete-first',
    replay: 're-creates the old resource; records it',
    recordMatchesAws: true,
    journal: { auto: 'drop', cli: 'drop' },
  },
  'skip-failed-superseded': {
    pipeline: 'failed',
    forward: 'failed CREATE whose proven orphan later activity may own',
    replay: 'sends nothing (nothing deleted); records the skip',
    recordMatchesAws: false,
    journal: { auto: 'keep', cli: 'drop' },
    cliDropsAfterWarning: true,
  },
  'skip-failed-mismatch': {
    pipeline: 'failed',
    forward: 'failed CREATE whose recorded physical id the record no longer names',
    replay: 'sends nothing (nothing deleted); records the skip',
    recordMatchesAws: false,
    journal: { auto: 'keep', cli: 'drop' },
    cliDropsAfterWarning: true,
  },
  'skip-failed-absent': {
    pipeline: 'failed',
    forward: 'failed UPDATE with no previous state, or no record',
    replay: 'sends nothing; records the skip',
    recordMatchesAws: true,
    journal: { auto: 'keep', cli: 'drop' },
  },
  'skip-failed-type-change': {
    pipeline: 'failed',
    forward: 'failed UPDATE that changed the Type (no in-place revert exists)',
    replay: 'sends nothing; records the skip',
    recordMatchesAws: true,
    journal: { auto: 'keep', cli: 'drop' },
  },

  // ---- any arm ----
  thrown: {
    pipeline: 'any',
    forward: 'any op whose replay call AWS refuses',
    replay: 'counts a failure; leaves the record as it was',
    recordMatchesAws: true,
    journal: { auto: 'keep', cli: 'keep' },
  },
  interrupted: {
    pipeline: 'any',
    forward: 'any op the replay had not reached when interrupted (Ctrl-C)',
    replay: 'stops; every unreached op stays pending, its record as the forward left it',
    recordMatchesAws: true,
    journal: { auto: 'keep', cli: 'keep' },
  },
};
