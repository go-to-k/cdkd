/**
 * Codegen + CI critic: the table of every rollback replay outcome
 * (go-to-k/cdkd#7313).
 *
 * THE CLASS THIS GUARDS
 * ---------------------
 * After an automatic rollback or `cdkd rollback`, the stack's record (or its
 * journal) did not describe what AWS holds, so the next command acted on a
 * wrong premise: #6375, #7071, #7233, #7310, each fixed alone. The rows of
 * `scripts/rollback-outcomes.ts` say, per outcome, what the replay leaves in
 * the record and what both callers do with the journal;
 * `tests/unit/deployment/rollback-outcome-invariant.test.ts` runs every row
 * against a fake AWS and fails when the replay disagrees with its row, or
 * leaves a record that does not match AWS with no journal behind it.
 *
 * WHAT THIS SCRIPT CHECKS (offline, TypeScript AST)
 * -------------------------------------------------
 *   - gap          — a member of `RollbackActionKind` / `FailedOpActionKind`
 *                    (`src/deployment/rollback-executor/types.ts`) with no row;
 *   - stale        — a row that names no member and no cross outcome;
 *   - undispatched — a member with no `case '<kind>':` in its replay's
 *                    dispatch (`replay-completed.ts` / `replay-failed.ts`),
 *                    so the row describes an arm that is not there;
 *   - result field — a field of `RollbackReplayResult` / `FailedOpReplayResult` /
 *                    `PerformRollbackResult` (the automatic rollback's)
 *                    with no `RESULT_FIELDS` line, or a line naming no field:
 *                    a new counter is how a new outcome reaches the journal;
 *   - stale file   — `docs/_generated/rollback-outcomes.{json,md}` is not what
 *                    this script writes.
 *
 * BOUNDS
 * ------
 * A new branch INSIDE an existing arm (a new way `revert` can end) adds no
 * member, no case and no result field, so this script cannot see it; the
 * invariant test sees it only when the arm's scenario reaches it. The
 * callers' journal rules are modelled in the invariant test, which fences
 * them against the callers' source.
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript-v6';
import { escapeCell } from './markdown-table.ts';
import {
  CALLERS,
  CROSS_OUTCOMES,
  RESULT_FIELDS,
  ROLLBACK_OUTCOMES,
  type CallerOutcome,
  type OutcomeRow,
} from './rollback-outcomes.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, '..');

export const OUT_JSON = resolve(repoRoot, 'docs/_generated/rollback-outcomes.json');
export const OUT_MD = resolve(repoRoot, 'docs/_generated/rollback-outcomes.md');

const EXECUTOR = 'src/deployment/rollback-executor';
export const TYPES_FILE = `${EXECUTOR}/types.ts`;
/** Where each union's members are dispatched. */
export const DISPATCH: Record<'completed' | 'failed', { union: string; file: string }> = {
  completed: { union: 'RollbackActionKind', file: `${EXECUTOR}/replay-completed.ts` },
  failed: { union: 'FailedOpActionKind', file: `${EXECUTOR}/replay-failed.ts` },
};
/** The result types the callers read their journal decision from. */
export const RESULT_INTERFACES: ReadonlyArray<{ file: string; name: string }> = [
  { file: TYPES_FILE, name: 'RollbackReplayResult' },
  { file: TYPES_FILE, name: 'FailedOpReplayResult' },
  { file: 'src/deployment/deploy-engine/rollback/perform.ts', name: 'PerformRollbackResult' },
];

/** Reads a repo file; injectable so the unit test runs on fixtures. */
export type SourceHost = (repoPath: string) => string;
const diskHost: SourceHost = (p) => readFileSync(resolve(repoRoot, p), 'utf8');

function parse(host: SourceHost, path: string): ts.SourceFile {
  return ts.createSourceFile(path, host(path), ts.ScriptTarget.Latest, true);
}

/** The string-literal members of `export type <name> = 'a' | 'b' ...`. */
export function unionMembers(sf: ts.SourceFile, name: string): string[] | undefined {
  for (const st of sf.statements) {
    if (!ts.isTypeAliasDeclaration(st) || st.name.text !== name) continue;
    const t = st.type;
    const parts = ts.isUnionTypeNode(t) ? t.types : [t];
    const out: string[] = [];
    for (const p of parts) {
      if (ts.isLiteralTypeNode(p) && ts.isStringLiteral(p.literal)) out.push(p.literal.text);
      else throw new Error(`${name} has a member that is not a string literal: ${p.getText(sf)}`);
    }
    return out;
  }
  return undefined;
}

/** The property names of `export interface <name>` (inherited ones excluded). */
export function interfaceFields(sf: ts.SourceFile, name: string): string[] | undefined {
  for (const st of sf.statements) {
    if (!ts.isInterfaceDeclaration(st) || st.name.text !== name) continue;
    return st.members.flatMap((m) =>
      ts.isPropertySignature(m) && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) ? [m.name.text] : []
    );
  }
  return undefined;
}

/**
 * Every `case '<literal>':` label of a `switch (action)` in a file: the
 * replay's dispatch, so a same-spelled label in another switch does not hide
 * a member the dispatch lost.
 */
export function caseLabels(sf: ts.SourceFile): Set<string> {
  const out = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isSwitchStatement(n) && ts.isIdentifier(n.expression) && n.expression.text === 'action') {
      for (const clause of n.caseBlock.clauses) {
        if (ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression)) out.add(clause.expression.text);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

export interface OutcomeReport {
  rows: Array<{ key: string } & OutcomeRow>;
  resultFields: Array<{ field: string; meaning: string }>;
}

export interface Findings {
  gaps: string[];
  stale: string[];
  undispatched: string[];
  resultFieldGaps: string[];
  resultFieldStale: string[];
}

export function analyze(
  host: SourceHost = diskHost,
  outcomes: Record<string, OutcomeRow> = ROLLBACK_OUTCOMES,
  resultFields: Record<string, string> = RESULT_FIELDS
): Findings {
  const types = parse(host, TYPES_FILE);
  const f: Findings = { gaps: [], stale: [], undispatched: [], resultFieldGaps: [], resultFieldStale: [] };
  const known = new Set<string>(CROSS_OUTCOMES);
  for (const key of CROSS_OUTCOMES) {
    if (outcomes[key] !== undefined && outcomes[key].pipeline !== 'any') {
      f.gaps.push(`cross outcome '${key}': its row says pipeline '${outcomes[key].pipeline}'`);
    }
  }
  for (const [pipeline, { union, file }] of Object.entries(DISPATCH)) {
    const members = unionMembers(types, union);
    // A renamed or moved union reads as zero members, which would pass every
    // row as stale only after the gaps vanished; refuse it outright.
    if (members === undefined || members.length === 0) throw new Error(`${TYPES_FILE} declares no ${union}`);
    const cases = caseLabels(parse(host, file));
    for (const m of members) {
      known.add(m);
      const row = outcomes[m];
      if (row === undefined) f.gaps.push(`${union} '${m}'`);
      else if (row.pipeline !== pipeline) f.gaps.push(`${union} '${m}': its row says pipeline '${row.pipeline}'`);
      if (!cases.has(m)) f.undispatched.push(`${union} '${m}' has no case in ${file}`);
    }
  }
  for (const key of Object.keys(outcomes)) {
    if (!known.has(key)) f.stale.push(key);
  }
  const fields = new Set<string>();
  for (const { file, name } of RESULT_INTERFACES) {
    const own = interfaceFields(file === TYPES_FILE ? types : parse(host, file), name);
    if (own === undefined || own.length === 0) throw new Error(`${file} declares no ${name}`);
    for (const field of own) fields.add(field);
  }
  for (const field of fields) if (!(field in resultFields)) f.resultFieldGaps.push(field);
  for (const field of Object.keys(resultFields)) if (!fields.has(field)) f.resultFieldStale.push(field);
  return f;
}

export function buildReport(
  outcomes: Record<string, OutcomeRow> = ROLLBACK_OUTCOMES,
  resultFields: Record<string, string> = RESULT_FIELDS
): OutcomeReport {
  const order = { completed: 0, failed: 1, any: 2 } as const;
  // Code-unit order, not `localeCompare`: the output must not move with the
  // host's ICU data or locale.
  const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return {
    rows: Object.entries(outcomes)
      .map(([key, row]) => ({ key, ...row }))
      .sort((a, b) => order[a.pipeline] - order[b.pipeline] || byText(a.key, b.key)),
    resultFields: Object.entries(resultFields)
      .map(([field, meaning]) => ({ field, meaning }))
      .sort((a, b) => byText(a.field, b.field)),
  };
}

const DECISION_WORD = { drop: 'dropped', keep: 'kept', 'keep-failed': 'failed op kept' } as const;
const CALLER_HEADING = { auto: 'Automatic rollback', cli: '`cdkd rollback`', cliRevertFailed: '`--revert-failed`' } as const;
const DROP_WORD = {
  'recorded-skip': ' after a recorded skip',
  'left-as-is': ', shown as left as-is',
  'warned-gone': ', warned as deleted outside cdkd',
} as const;

function callerCell(row: OutcomeRow, caller: (typeof CALLERS)[number]): string {
  const o: CallerOutcome = row.callers[caller];
  const why = row.dropOverMismatch?.[caller];
  return `${DECISION_WORD[o.decision]}${why ? DROP_WORD[why] : ''}; record ${o.recordMatchesAws ? 'matches' : '**differs**'}`;
}

export function renderMarkdown(report: OutcomeReport): string {
  const lines = [
    // Unlisted: a published page must be in the sidebar or say so (#2467).
    '---',
    'title: "Rollback replay outcomes"',
    'unlisted: true',
    '---',
    '',
    '<!-- Generated by scripts/gen-rollback-outcomes.ts from scripts/rollback-outcomes.ts. Do not edit. -->',
    '',
    '# Rollback replay outcomes',
    '',
    'Every outcome the rollback replay can meet (go-to-k/cdkd#7313), and what each of the three',
    'replays that meet a journal leaves: the automatic rollback, a plain `cdkd rollback`, and',
    '`cdkd rollback --revert-failed`. `tests/unit/deployment/rollback-outcome-invariant.test.ts`',
    'runs each row through each of them against a fake AWS and asserts the cell.',
    '',
    '- **record matches**: every record names a resource AWS holds with the properties AWS',
    '  reports, and every resource AWS still holds is named by a record, an orphan record, or',
    '  the `--orphan` request.',
    '- **dropped / kept / failed op kept**: the journal after the replay. The automatic rollback',
    '  keeps the whole segment on a failure, skip or interrupt, and after a clean replay keeps',
    '  the failed ops it did not settle for `--revert-failed`. `cdkd rollback` pops the segment',
    '  on no failure and no interrupt.',
    '- A record that differs is never left with the journal dropped, except after a recorded',
    '  skip (a `ROLLBACK_RESOURCE_SKIPPED` event, exit 2), or by a plain `cdkd rollback` for a',
    '  failed op its preview names `(left as-is) ... pass --revert-failed`.',
    '',
    `| Outcome | Replay | Forward outcome | What the replay does | ${CALLERS.map((c) => CALLER_HEADING[c]).join(' | ')} |`,
    `| --- | --- | --- | --- | ${CALLERS.map(() => '---').join(' | ')} |`,
  ];
  for (const r of report.rows) {
    lines.push(
      `| \`${r.key}\` | ${r.pipeline} | ${escapeCell(r.forward)} | ${escapeCell(r.replay)} | ` +
        `${CALLERS.map((c) => callerCell(r, c)).join(' | ')} |`
    );
  }
  lines.push('', '## Result fields', '', '| Field | What the callers do with it |', '| --- | --- |');
  for (const { field, meaning } of report.resultFields) {
    lines.push(`| \`${field}\` | ${escapeCell(meaning)} |`);
  }
  lines.push('');
  return lines.join('\n');
}

export const serializeReport = (report: OutcomeReport): string => JSON.stringify(report, null, 2) + '\n';

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

function main(): void {
  const report = buildReport();
  const json = serializeReport(report);
  const md = renderMarkdown(report);
  if (process.argv.includes('--check')) {
    const f = analyze();
    const staleFiles = [
      [OUT_JSON, json],
      [OUT_MD, md],
    ]
      .filter(([path, content]) => !existsSync(path!) || readFileSync(path!, 'utf8') !== content)
      .map(([path]) => relative(repoRoot, path!));
    const total =
      f.gaps.length +
      f.stale.length +
      f.undispatched.length +
      f.resultFieldGaps.length +
      f.resultFieldStale.length +
      staleFiles.length;
    if (total > 0) {
      const section = (head: string, items: string[], tag: string): string =>
        items.length > 0 ? head + items.map((i) => `  ${tag}: ${i}\n`).join('') : '';
      process.stderr.write(
        'rollback-outcomes: FAIL\n' +
          section(
            'A rollback action has no row in scripts/rollback-outcomes.ts — add one saying what the\n' +
              'replay leaves in the record and the journal, and its scenario in\n' +
              'tests/unit/deployment/rollback-outcome-invariant.test.ts (#7313):\n',
            f.gaps,
            'gap'
          ) +
          section('Rows that name no rollback action — delete them:\n', f.stale, 'stale') +
          section('Rollback actions the replay does not dispatch:\n', f.undispatched, 'undispatched') +
          section(
            'Replay result fields with no RESULT_FIELDS line — say what the callers do with them:\n',
            f.resultFieldGaps,
            'result field'
          ) +
          section('RESULT_FIELDS lines that name no result field — delete them:\n', f.resultFieldStale, 'stale field') +
          section('Generated files are stale — run `vp run gen:rollback-outcomes`:\n', staleFiles, 'stale file')
      );
      process.exit(1);
    }
    process.stderr.write(
      `rollback-outcomes: OK — ${report.rows.length} outcomes, ${report.resultFields.length} result fields, 0 gaps.\n`
    );
    return;
  }
  atomicWrite(OUT_JSON, json);
  atomicWrite(OUT_MD, md);
  process.stderr.write(`rollback-outcomes: wrote rollback-outcomes.{json,md} — ${report.rows.length} outcomes.\n`);
}

const isMainModule = (): boolean => Boolean(process.argv[1]) && resolve(process.argv[1]!) === __filename;

if (isMainModule()) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`rollback-outcomes: failed — ${(err as Error).message}\n`);
    process.exit(1);
  }
}
