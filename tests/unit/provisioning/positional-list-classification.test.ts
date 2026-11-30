/**
 * go-to-k/cdkd#7414: every positional `uniqueItems` list of a type the
 * classification holds a row for is classified, against the committed capture
 * of the registry schemas, and only `measured-unordered` rows reach drift as
 * sets. A schema change adding such a list to a classified type fails here
 * until someone decides it; a list the schema drops leaves a stale row that
 * fails too.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import {
  POSITIONAL_SETS_PATH,
  serializePositionalSetsSnapshot,
} from '../../../scripts/refresh-registry-unordered-paths.ts';
import { driftPathOf } from '../../../scripts/gen-unordered-paths.ts';
import {
  POSITIONAL_LIST_CLASSIFICATION,
  measuredUnorderedPathsOf,
} from '../../../src/provisioning/positional-list-classification.js';
import { registryDriftUnorderedPaths } from '../../../src/provisioning/registry-unordered-paths.js';
import { UNORDERED_PATHS_SNAPSHOT } from '../../../src/provisioning/unordered-paths-snapshot.generated.js';
import {
  matchesPathPrefix,
  orderSignificantIdArrayPaths,
} from '../../../src/analyzer/drift-normalize.js';

const text = readFileSync(POSITIONAL_SETS_PATH, 'utf8');
const capture = JSON.parse(text) as { types: Record<string, string[][]> };
const rows = Object.entries(POSITIONAL_LIST_CLASSIFICATION);

describe('positional uniqueItems lists are classified (go-to-k/cdkd#7414)', () => {
  it('reads the real capture (literal floors: an emptied capture fails here)', () => {
    const types = Object.keys(capture.types);
    expect(types.length).toBeGreaterThan(100);
    expect(Object.values(capture.types).reduce((n, p) => n + p.length, 0)).toBeGreaterThan(400);
    // The writer's own format, so a refresh diffs per type.
    expect(serializePositionalSetsSnapshot(JSON.parse(text))).toBe(text);
  });

  it('holds at least one row per verdict', () => {
    const verdicts = new Set(rows.flatMap(([, r]) => Object.values(r).map((row) => row.verdict)));
    expect([...verdicts].sort()).toEqual(['measured-unordered', 'order-significant', 'unmeasured']);
  });

  it.each(rows)('%s classifies exactly the lists its schema leaves positional', (type, table) => {
    const captured = (capture.types[type] ?? []).map(driftPathOf).sort();
    expect(captured.length, `${type} is not in the capture: its row is stale`).toBeGreaterThan(0);
    expect(Object.keys(table).sort()).toEqual(captured);
  });

  it.each(rows)('%s: only measured-unordered rows compare as sets', (type, table) => {
    const declared = registryDriftUnorderedPaths(type);
    for (const [path, row] of Object.entries(table)) {
      expect(row.evidence.length).toBeGreaterThan(0);
      if (row.verdict === 'measured-unordered') {
        expect(row.evidence).toMatch(/#\d+/);
        expect(declared).toContain(path);
        // The schema snapshot never holds it (the capture is the positional
        // half), and it is not declared order-significant.
        expect(UNORDERED_PATHS_SNAPSHOT.get(type) ?? []).not.toContain(path);
        expect(matchesPathPrefix(path.slice(0, -2), orderSignificantIdArrayPaths(type))).toBe(false);
      } else {
        expect(declared).not.toContain(path);
      }
    }
    expect(measuredUnorderedPathsOf(type)).toEqual(
      Object.keys(table).filter((p) => table[p]!.verdict === 'measured-unordered')
    );
  });

  it('answers nothing for a type with no row, or an inherited key', () => {
    expect(measuredUnorderedPathsOf('AWS::SQS::Queue')).toEqual([]);
    expect(measuredUnorderedPathsOf('constructor')).toEqual([]);
  });
});
