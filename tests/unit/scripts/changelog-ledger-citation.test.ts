import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assembleChangelog } from '../../../scripts/assemble-changelog.js';
import { describe, expect, it } from 'vite-plus/test';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
/**
 * Assembled in memory: the document is a build artifact, so reading it from disk depends on the
 * generator having run.
 */
const assembled = () => assembleChangelog(REPO_ROOT);
const LEDGER = join(REPO_ROOT, 'docs', '_generated', 'integ-last-run.tsv');

const CITATION = /\(`([a-z0-9][a-z0-9-]*)`,\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)(?:,\s*(PASS|FAIL))?(?:,\s*(\d+)\s*s)?\)/g;

interface LedgerRow {
  readonly lastRunIso: string;
  readonly result: string;
  readonly durationS: string;
}

function readLedger(): Map<string, LedgerRow> {
  const rows = new Map<string, LedgerRow>();
  for (const line of readFileSync(LEDGER, 'utf8').split('\n')) {
    if (line.startsWith('#') || line.trim() === '') continue;
    const [test, lastRunIso, result, durationS] = line.split('\t');
    if (test === undefined || lastRunIso === undefined) continue;
    rows.set(test, { lastRunIso, result: result ?? '', durationS: durationS ?? '' });
  }
  return rows;
}

/** Fenced code may quote a ledger row as an example. */
function prose(markdown: string): string {
  return markdown.replace(/^```[\s\S]*?^```/gm, '');
}

describe('changelog citations of the integ ledger', () => {
  const ledger = readLedger();
  const text = prose(assembled());
  const citations = [...text.matchAll(CITATION)];

  it('parses the ledger it checks against', () => {
    expect(ledger.size).toBeGreaterThanOrEqual(200);
    expect(ledger.get('s3-lifecycle')).toBeDefined();
  });

  it('names a test the ledger actually holds', () => {
    for (const [, test] of citations) {
      expect(ledger.has(test as string), `changelog cites unknown integ test '${test}'`).toBe(true);
    }
  });

  it('cites the run the ledger currently records, not a superseded one', () => {
    const stale = citations
      .filter(([, test, iso]) => ledger.get(test as string)?.lastRunIso !== iso)
      .map(([, test, iso]) => `${test}: cited ${iso}, ledger has ${ledger.get(test as string)?.lastRunIso}`);
    expect(
      stale,
      'a changelog entry cites an integ run the ledger no longer holds — the lane re-ran the fixture ' +
        'after the prose was written, and one row per test means the cited run is gone. Re-derive the ' +
        'citation from docs/_generated/integ-last-run.tsv.'
    ).toEqual([]);
  });

  it('cites the result and duration that row actually carries', () => {
    const wrong: string[] = [];
    for (const [, test, , result, durationS] of citations) {
      const row = ledger.get(test as string);
      if (row === undefined) continue;
      if (result !== undefined && result !== row.result) {
        wrong.push(`${test}: cited result ${result}, ledger has ${row.result}`);
      }
      if (durationS !== undefined && durationS !== row.durationS) {
        wrong.push(`${test}: cited ${durationS}s, ledger has ${row.durationS}s`);
      }
    }
    expect(wrong).toEqual([]);
  });
});
