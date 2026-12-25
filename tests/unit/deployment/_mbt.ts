/**
 * Model-based testing: the TLC traces of `tests/fixtures/tla-mbt/<model>.json`
 * (written by `specs/tla/run.sh mbt <model>`, specs/tla/README.md "Model-based
 * testing") and the vocabulary each model's mapper knows. A label no mapper
 * entry names fails the replay (and the fixture test) instead of being
 * skipped.
 */
import { readFileSync } from 'node:fs';

export type TlaValue = number | string | boolean | TlaValue[] | { [key: string]: TlaValue };
export type TlaState = Record<string, TlaValue>;
export interface TraceStep {
  action: string;
  label: string;
  state: TlaState;
}
export interface Trace {
  kind: 'witness' | 'coverage';
  config: string;
  violates?: string;
  covers?: string[];
  steps: TraceStep[];
}
export interface TraceFile {
  model: string;
  generatedBy: string;
  targets: {
    labels: string[];
    pairs: string[];
    /** Targets only behaviors the harness cannot take reach, with the rule(s) (`rules`). */
    unrealizable: Record<string, string>;
    rules: Record<string, string>;
  };
  traces: Trace[];
}

export function loadTraces(model: 'journal' | 'segments' | 'traits' | 'dag'): TraceFile {
  const url = new URL(`../../fixtures/tla-mbt/${model}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as TraceFile;
}

/** A trace's name in test titles: its config and index, and its labels. */
export function traceTitle(t: Trace, k: number): string {
  return `${t.kind} ${t.config}#${k}${t.violates ? ` (${t.violates})` : ''}`;
}

/**
 * Per model, every label its mapper knows: `effect` labels map to a step of
 * the harness (an S3 write or an AWS call, the anchor a crash point is placed
 * after); `abstract` ones have no step of their own (the reason is the value).
 */
export const VOCABULARY: Record<'journal' | 'segments' | 'traits' | 'dag', Record<string, string>> = {
  journal: {
    Init: 'abstract: an empty stack, no record, no journal, no ledger',
    DeployStart: 'starts a `DeployEngine.deploy` (--no-rollback): its read of the journal writes nothing',
    LedgerPut: 'effect: the create-tokens.json PUT before a create',
    'Create:new': 'effect: the fake AWS create',
    'Create:handedBack': 'effect: the fake AWS create the ledger token hands the earlier copy back to',
    Update: 'effect: the fake AWS update',
    SaveState: 'effect: the per-resource state.json PUT',
    Fail: 'abstract: picks the op that fails (failOn / failMode); the failure itself writes nothing',
    'Fail:twoInFlight': 'abstract: two ops with an intent written and nothing created both fail (failOn + alsoFail)',
    FailSave: 'effect: the pre-rollback state.json PUT',
    FailJournal: 'effect: the rollback-journal.json PUT of the new segment',
    FinalSave: 'effect: the success state.json PUT',
    Settle: 'effect: the rollback-journal.json DELETE (the ledger forget follows in the same settle)',
    SettleDelFail: 'abstract: the journal DELETE refused (deleteFails); a refused write lands nothing',
    RbStart: 'starts `cdkd rollback`: loading the journal writes nothing',
    'RbAct:acted': 'effect: the fake AWS delete (CREATE op) or update (UPDATE op) of the replay',
    'RbAct:absent': 'abstract: an op whose record holds no copy any more (already done) is skipped, nothing sent',
    'RbAct:mismatch': 'abstract: an op whose record holds another copy (a later attempt) is skipped, nothing sent',
    RbSave: 'effect: the per-op state.json PUT',
    RbLetGo: 'effect: the create-tokens.json PUT letting a taken-back create go',
    RbPop: 'effect: the rollback-journal.json write that pops the segment',
    Crash: 'kill -9 right after the step of the last effect before it',
    DsStart: 'starts `runDestroyForStack`: its snapshot of the record writes nothing',
    DsMark: 'effect: the destroyUnsettled state.json PUT before the first delete (#9194)',
    DsDel: 'effect: the fake AWS delete of a recorded or journaled resource',
    DsSave: 'effect: the incremental state.json PUT dropping the deleted rows',
    DsToken: 'effect: the fake AWS delete of a create only the ledger names',
    DsDeleteLedger: "effect: the create-tokens.json DELETE, deleteState's first",
    DsDeleteJournal: 'effect: the rollback-journal.json DELETE, before the record',
    DsDeleteRecord: 'effect: the state.json DELETE',
    DsKeep: 'the destroy ends keeping the record: AWS refuses every delete the model did not make (failDeleteOf), or the next deleteState delete',
  },
  segments: {
    Init: 'two kept segments of delete-first replacements of P with C reading P (the (F) history)',
    StepP: "the replay of P's op of the newest segment (its effects: the reversal's delete and re-create)",
    StepC: "the replay of C's op, then the pop when it is the segment's last",
    Interrupt: 'Ctrl-C (SIGINT) after the run completed the steps before it',
    Rerun: 'a new `cdkd rollback` run',
  },
  dag: {
    Init: 'abstract: nodes a, b, c are R0, R1 (reads R0), R2 at concurrency 2; nothing created, nothing saved',
    Dispatch: 'abstract: the executor starts a node (its create call is the next scheduled point)',
    Skip: 'abstract: a node whose dependency failed is never started',
    CallOK: 'effect: the scheduled point of the create call returning its id',
    Complete:
      'S10: abstract (with no post-create await, the node completes in the turn its call returned); S10w: the scheduled point of the post-create window (create.ts#provisionCreate) ending',
    Record: 'abstract: the create is recorded in newResources in the turn its call returned (create.ts#provisionCreate)',
    'Fail:called':
      'S10: abstract (the create call already returned with failWithId: it threw then); S10w after its record: the window rejects',
    'Fail:made': 'effect: the create call returning, failing with the id it made (failWithId)',
    'Fail:none': 'effect: the create call returning, failing with nothing made (failNoId)',
    SaveStart: 'abstract: a save starts (its scheduled point is its landing)',
    'SaveEnd:ok': 'effect: the scheduled point of a state.json save landing',
    'SaveEnd:fail': 'effect: the scheduled point of a state.json save, refused',
    Drain: 'abstract: no node left to run',
    EngineFinish: 'abstract: the engine exits through its own path (its journal write is no scheduled point)',
    'TailCheck:resave': 'abstract: a re-save of what a failed save left behind starts (#7700)',
    'TailCheck:final': 'abstract: on to the final save',
    'ResaveDone:final': 'abstract: the re-save landed; on to the final save',
    'ResaveDone:journal': 'abstract: the re-save failed too: the run journals its ops and throws',
    'FinalSave:ok': 'effect: the scheduled point of the final state.json save landing',
    'FinalSave:fail': 'effect: the scheduled point of the final state.json save, refused',
    Sigint1: "effect: the engine's own SIGINT handler (deploy-flow.ts)",
    Sigint2: "effect: the CLI's second Ctrl+C: the force-quit flush starts",
    FlushWaitDone: 'abstract: the flush stops waiting for the save chain',
    FlushWrite: "effect: the flush's journal write (its first segment); none when it has nothing to journal",
    'FlushRecheck:add': "effect: the flush's journal amend (or its first segment's write, when its first pass had nothing)",
    'FlushRecheck:done': 'abstract: the re-check finds nothing new; the process exits',
    FQExit: 'abstract: the process exits after the flush',
    Done: 'abstract: stuttering after the exit',
  },
  // The traits model's labels are generated (`Step:<phase>:<op>:<resource>:<outcome>`): see TRAITS_LABEL.
  traits: {},
};

/**
 * Every label the traits mapper knows (traits-mbt.test.ts): the Init per arm,
 * a free AWS tick, the end of an empty op list, and each op of each phase with
 * its outcome (a pre-fix witness's `fail-transient`, `fail-conflict`,
 * `fail-unmatched`, `fail-testing` and `fail-lost` included: the fixed code makes none of them, and the
 * invariant is what is checked).
 */
export const TRAITS_LABEL =
  /^(Init:(deploy|rbRev|rbFail|rbLost|rbLate)|EnvTick|Finish|Step:(fwd|rb|destroy|replace):(cr|crLate|del|delOld|upd|rp|pre|preR|fwdRep|fwdFail|fwdLost|fwdLate|rvLost):[PCF]:(ok|retry|conflict-retry|fail-(perm|refused|transient|conflict|lost|unmatched|testing)))$/;

/** Whether `label` is one the model's mapper knows. */
export function knownLabel(model: 'journal' | 'segments' | 'traits' | 'dag', label: string): boolean {
  return model === 'traits' ? TRAITS_LABEL.test(label) : Object.hasOwn(VOCABULARY[model], label);
}
