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

export function loadTraces(model: 'journal' | 'segments' | 'traits'): TraceFile {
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
export const VOCABULARY: Record<'journal' | 'segments' | 'traits', Record<string, string>> = {
  journal: {
    Init: 'abstract: an empty stack, no record, no journal, no ledger',
    DeployStart: 'starts a `DeployEngine.deploy` (--no-rollback): its read of the journal writes nothing',
    LedgerPut: 'effect: the create-tokens.json PUT before a create',
    'Create:new': 'effect: the fake AWS create',
    'Create:handedBack': 'effect: the fake AWS create the ledger token hands the earlier copy back to',
    Update: 'effect: the fake AWS update',
    SaveState: 'effect: the per-resource state.json PUT',
    Fail: 'abstract: picks the op that fails (failOn / failMode); the failure itself writes nothing',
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
    DsDel: 'effect: the fake AWS delete of a recorded or journaled resource',
    DsToken: 'effect: the fake AWS delete of a create only the ledger names',
    DsDeleteState: 'effect: the state.json DELETE (the ledger and journal go with it)',
    DsKeep: 'the destroy ends keeping the record: AWS refuses every delete the model did not make (failDeleteOf)',
  },
  segments: {
    Init: 'two kept segments of delete-first replacements of P with C reading P (the (F) history)',
    StepP: "the replay of P's op of the newest segment (its effects: the reversal's delete and re-create)",
    StepC: "the replay of C's op, then the pop when it is the segment's last",
    Interrupt: 'Ctrl-C (SIGINT) after the run completed the steps before it',
    Rerun: 'a new `cdkd rollback` run',
  },
  // The traits model's labels are generated (`Step:<phase>:<op>:<resource>:<outcome>`): see TRAITS_LABEL.
  traits: {},
};

/**
 * Every label the traits mapper knows (mbt-traits.test.ts): the Init per arm,
 * a free AWS tick, the end of an empty op list, and each op of each phase with
 * its outcome (a pre-fix witness's `fail-transient`, `fail-conflict` and
 * `fail-lost` included: the fixed code makes none of them, and the
 * invariant is what is checked).
 */
export const TRAITS_LABEL =
  /^(Init:(deploy|rbRev|rbFail|rbLost|rbLate)|EnvTick|Finish|Step:(fwd|rb|destroy|replace):(cr|crLate|del|delOld|upd|rp|pre|preR|fwdRep|fwdFail|fwdLost|fwdLate|rvLost):[PCF]:(ok|retry|conflict-retry|fail-(perm|refused|transient|conflict|lost)))$/;

/** Whether `label` is one the model's mapper knows. */
export function knownLabel(model: 'journal' | 'segments' | 'traits', label: string): boolean {
  return model === 'traits' ? TRAITS_LABEL.test(label) : Object.hasOwn(VOCABULARY[model], label);
}
