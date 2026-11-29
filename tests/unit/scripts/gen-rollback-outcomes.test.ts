/**
 * go-to-k/cdkd#7313: `scripts/gen-rollback-outcomes.ts --check` fails when a
 * rollback action or a replay result field has no row, a row names nothing,
 * or an action is not dispatched. Each verdict is driven from a fixture, and
 * the real tree is read with a floor so "parsed nothing" cannot pass as clean.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vite-plus/test';
import {
  DISPATCH,
  RESULT_INTERFACES,
  TYPES_FILE,
  analyze,
  buildReport,
  renderMarkdown,
  serializeReport,
  OUT_JSON,
  OUT_MD,
  type SourceHost,
} from '../../../scripts/gen-rollback-outcomes.ts';
import { CROSS_OUTCOMES, type OutcomeRow } from '../../../scripts/rollback-outcomes.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const TYPES = `
export type RollbackActionKind = 'delete' | 'revert';
export type FailedOpActionKind = 'skip-failed-noop';
export interface RollbackReplayResult { failures: number; skipped: number }
export interface FailedOpReplayResult extends RollbackReplayResult { remainingFailedOps: unknown[] }
`;
const COMPLETED = `switch (action) { case 'delete': break; case 'revert': break; }`;
const FAILED = `switch (action) { case 'skip-failed-noop': break; }`;
const PERFORM_FILE = RESULT_INTERFACES.find((r) => r.name === 'PerformRollbackResult')!.file;
const PERFORM = `export interface PerformRollbackResult { failures: number; superseded: unknown[] }`;

function host(over: Record<string, string> = {}): SourceHost {
  const files: Record<string, string> = {
    [TYPES_FILE]: TYPES,
    [DISPATCH.completed.file]: COMPLETED,
    [DISPATCH.failed.file]: FAILED,
    [PERFORM_FILE]: PERFORM,
    ...over,
  };
  return (p) => {
    const hit = files[p];
    if (hit === undefined) throw new Error(`no fixture for ${p}`);
    return hit;
  };
}

const clean_ = { decision: 'drop', recordMatchesAws: true } as const;
const row = (pipeline: OutcomeRow['pipeline']): OutcomeRow => ({
  pipeline,
  forward: 'f',
  replay: 'r',
  callers: { auto: clean_, cli: clean_, cliRevertFailed: clean_ },
});

const ROWS: Record<string, OutcomeRow> = {
  delete: row('completed'),
  revert: row('completed'),
  'skip-failed-noop': row('failed'),
  ...Object.fromEntries(CROSS_OUTCOMES.map((k) => [k, row('any')])),
};
const FIELDS = { failures: 'x', skipped: 'x', remainingFailedOps: 'x', superseded: 'x' };

const clean = { gaps: [], stale: [], undispatched: [], resultFieldGaps: [], resultFieldStale: [] };

describe('gen-rollback-outcomes analyze', () => {
  it('a complete fixture is clean', () => {
    expect(analyze(host(), ROWS, FIELDS)).toEqual(clean);
  });

  it('a new action with no row is a gap', () => {
    const types = TYPES.replace("'delete' | 'revert'", "'delete' | 'revert' | 'retry'");
    const completed = COMPLETED.replace('}', "case 'retry': break; }");
    expect(analyze(host({ [TYPES_FILE]: types, [DISPATCH.completed.file]: completed }), ROWS, FIELDS)).toEqual({
      ...clean,
      gaps: ["RollbackActionKind 'retry'"],
    });
  });

  it('a row under the wrong pipeline is a gap', () => {
    expect(analyze(host(), { ...ROWS, delete: row('failed') }, FIELDS).gaps).toEqual([
      "RollbackActionKind 'delete': its row says pipeline 'failed'",
    ]);
  });

  it('a cross outcome under a replay pipeline is a gap', () => {
    expect(analyze(host(), { ...ROWS, thrown: row('completed') }, FIELDS).gaps).toEqual([
      "cross outcome 'thrown': its row says pipeline 'completed'",
    ]);
  });

  it('a case in another switch does not count as dispatched', () => {
    const completed = COMPLETED.replace("case 'revert': break; ", '') + " switch (other) { case 'revert': break; }";
    expect(analyze(host({ [DISPATCH.completed.file]: completed }), ROWS, FIELDS).undispatched).toEqual([
      `RollbackActionKind 'revert' has no case in ${DISPATCH.completed.file}`,
    ]);
  });

  it('a row naming no action is stale', () => {
    expect(analyze(host(), { ...ROWS, gone: row('completed') }, FIELDS).stale).toEqual(['gone']);
  });

  it('an action with no case in its dispatch is undispatched', () => {
    const completed = COMPLETED.replace("case 'revert': break; ", '');
    expect(analyze(host({ [DISPATCH.completed.file]: completed }), ROWS, FIELDS).undispatched).toEqual([
      `RollbackActionKind 'revert' has no case in ${DISPATCH.completed.file}`,
    ]);
  });

  it('a new result field with no line, and a line naming no field, both fail', () => {
    const types = TYPES.replace('skipped: number', 'skipped: number; deferred: number');
    const f = analyze(host({ [TYPES_FILE]: types }), ROWS, { ...FIELDS, gone: 'x' });
    expect({ gaps: f.resultFieldGaps, stale: f.resultFieldStale }).toEqual({ gaps: ['deferred'], stale: ['gone'] });
  });

  it("a new field of the automatic rollback's result needs a line", () => {
    const perform = PERFORM.replace('superseded: unknown[]', 'superseded: unknown[]; kept: number');
    expect(analyze(host({ [PERFORM_FILE]: perform }), ROWS, FIELDS).resultFieldGaps).toEqual(['kept']);
  });

  it('a renamed union is refused, not read as empty', () => {
    const types = TYPES.replace('FailedOpActionKind', 'FailedKind');
    expect(() => analyze(host({ [TYPES_FILE]: types }), ROWS, FIELDS)).toThrow(/declares no FailedOpActionKind/);
  });
});

describe('gen-rollback-outcomes on the real tree', () => {
  it('is clean, and reads every action of both unions', () => {
    expect(analyze()).toEqual(clean);
    const report = buildReport();
    // Floors: 13 completed-op actions, 12 failed-op actions, 5 cross outcomes
    // and 14 result fields when this test was written. A parse that silently
    // reads less fails here before it can pass every row as clean.
    expect(report.rows.filter((r) => r.pipeline === 'completed').length).toBeGreaterThanOrEqual(13);
    expect(report.rows.filter((r) => r.pipeline === 'failed').length).toBeGreaterThanOrEqual(12);
    expect(report.rows.filter((r) => r.pipeline === 'any').length).toBe(5);
    expect(report.resultFields.length).toBeGreaterThanOrEqual(14);
  });

  it('the committed table is what the script writes', () => {
    const report = buildReport();
    expect(readFileSync(OUT_JSON, 'utf8')).toBe(serializeReport(report));
    expect(readFileSync(OUT_MD, 'utf8')).toBe(renderMarkdown(report));
    expect(OUT_JSON.startsWith(repoRoot)).toBe(true);
  });
});
