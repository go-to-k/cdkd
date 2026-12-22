#!/usr/bin/env node

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

export const LEDGER_PATH = join(REPO_ROOT, 'docs/_generated/integ-last-run.tsv');

const COLUMNS = 6;

/**
 * Never use Date.parse (no zone means local time); this fixed-width UTC form compares
 * chronologically as a string.
 */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export interface LedgerRow {
  test: string;
  lastRunIso: string;
  raw: string;
  line: number;
}

export interface ParsedLedger {
  header: string[];
  rows: LedgerRow[];
}

export function parseLedger(content: string): ParsedLedger {
  const header: string[] = [];
  const rows: LedgerRow[] = [];

  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineNo = i + 1;

    if (line === '') continue;

    if (line.startsWith('#')) {
      if (rows.length > 0) {
        throw new Error(
          `integ-last-run.tsv line ${lineNo}: comment line appears after data rows; ` +
            `the header comment block must be contiguous at the top of the file`,
        );
      }
      header.push(line);
      continue;
    }

    const fields = line.split('\t');
    if (fields.length !== COLUMNS) {
      throw new Error(
        `integ-last-run.tsv line ${lineNo}: expected ${COLUMNS} tab-separated columns ` +
          `(test, last_run_iso, result, duration_s, flow, note) but found ${fields.length}: ${JSON.stringify(line)}`,
      );
    }

    const [test, lastRunIso] = fields as [string, string, string, string, string, string];
    if (test.trim() === '') {
      throw new Error(`integ-last-run.tsv line ${lineNo}: empty test name`);
    }
    if (/\s/.test(test)) {
      throw new Error(
        `integ-last-run.tsv line ${lineNo}: test name ${JSON.stringify(test)} contains ` +
          `whitespace (a fixture directory name never does; is the duration in column 1?)`,
      );
    }
    if (!ISO_UTC.test(lastRunIso)) {
      throw new Error(
        `integ-last-run.tsv line ${lineNo}: malformed last_run_iso ${JSON.stringify(lastRunIso)} ` +
          `for test ${JSON.stringify(test)} (expected a UTC instant of exactly the form ` +
          `YYYY-MM-DDTHH:MM:SSZ, e.g. 2026-07-20T09:15:00Z — the trailing Z is required, ` +
          `since a timezone-less timestamp would make the normalizer's output depend on the ` +
          `local timezone)`,
      );
    }

    rows.push({ test, lastRunIso, raw: line, line: lineNo });
  }

  return { header, rows };
}

export function dedupeRows(rows: LedgerRow[]): LedgerRow[] {
  const winners = new Map<string, LedgerRow>();
  for (const row of rows) {
    const current = winners.get(row.test);
    if (current === undefined || row.lastRunIso > current.lastRunIso) {
      winners.set(row.test, row);
    }
  }
  return [...winners.values()];
}

/**
 * Not localeCompare: CI compares the committed file byte-for-byte, so the order must not depend on
 * locale.
 */
export function sortRows(rows: LedgerRow[]): LedgerRow[] {
  return [...rows].sort((a, b) => (a.test < b.test ? -1 : a.test > b.test ? 1 : 0));
}

export function serializeLedger(header: string[], rows: LedgerRow[]): string {
  return [...header, ...rows.map((r) => r.raw)].join('\n') + '\n';
}

export function normalizeLedger(content: string): string {
  const { header, rows } = parseLedger(content);
  return serializeLedger(header, sortRows(dedupeRows(rows)));
}

export const FUTURE_TOLERANCE_S = 300;

export function findFutureRows(rows: LedgerRow[], nowIso: string): LedgerRow[] {
  if (!ISO_UTC.test(nowIso)) throw new Error(`findFutureRows: nowIso ${JSON.stringify(nowIso)} is not YYYY-MM-DDTHH:MM:SSZ`);
  const limit = isoPlusSeconds(nowIso, FUTURE_TOLERANCE_S);
  return rows.filter((r) => r.lastRunIso > limit);
}

function isoPlusSeconds(iso: string, s: number): string {
  const [y, mo, d, h, mi, se] = iso.match(/\d+/g)!.map(Number) as [number, number, number, number, number, number];
  return new Date(Date.UTC(y, mo - 1, d, h, mi, se + s)).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function nowUtcIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function findDuplicateTests(rows: LedgerRow[]): string[] {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.test, (counts.get(row.test) ?? 0) + 1);
  return [...counts.entries()].filter(([, n]) => n > 1).map(([test]) => test);
}

/** Reports the predecessor at each break, as it is the misplaced row (`b` in `b, a`). */
export function findOutOfOrderTests(rows: LedgerRow[]): string[] {
  const out: string[] = [];
  for (let i = 1; i < rows.length; i++) {
    if (rows[i]!.test < rows[i - 1]!.test) out.push(rows[i - 1]!.test);
  }
  return out;
}

export function main(argv: string[]): number {
  try {
    return run(argv);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

function run(argv: string[]): number {
  const check = argv.includes('--check');
  const ledgerPath = argv.find((a) => !a.startsWith('--')) ?? LEDGER_PATH;
  const original = readFileSync(ledgerPath, 'utf8');
  // Must run before dedupe: a future-dated row would silently delete the real one.
  const future = findFutureRows(parseLedger(original).rows, nowUtcIso());
  if (future.length > 0) {
    const list = future.map((r) => `line ${r.line} ${r.test} ${r.lastRunIso}`).join(', ');
    throw new Error(
      `integ-last-run.tsv: future-dated last_run_iso (${list}) would win dedupe and delete a real later run; ` +
        `rewrite it with \`date -u +%Y-%m-%dT%H:%M:%SZ\` taken when the run finished`,
    );
  }
  const normalized = normalizeLedger(original);

  if (normalized === original) {
    console.log(
      `integ-last-run.tsv is normalized (${parseLedger(original).rows.length} rows, one per test).`,
    );
    return 0;
  }

  if (check) {
    const { rows } = parseLedger(original);
    const duplicates = findDuplicateTests(rows);
    const outOfOrder = findOutOfOrderTests(rows);
    console.error('integ-last-run.tsv is not normalized.');
    if (duplicates.length > 0) {
      console.error(`  duplicated tests (${duplicates.length}): ${duplicates.join(', ')}`);
    }
    if (outOfOrder.length > 0) {
      console.error(`  out-of-order tests (${outOfOrder.length}): ${outOfOrder.join(', ')}`);
    }
    console.error('  fix: vp run integ-ledger-normalize');
    return 1;
  }

  writeFileSync(ledgerPath, normalized, 'utf8');
  console.log(
    `Normalized integ-last-run.tsv (${parseLedger(normalized).rows.length} rows, one per test).`,
  );
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv.slice(2)));
}
