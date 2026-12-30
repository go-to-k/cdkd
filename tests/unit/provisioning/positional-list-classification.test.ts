import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import {
  POSITIONAL_SETS_PATH,
  serializePositionalSetsSnapshot,
} from '../../../scripts/refresh-registry-unordered-paths.ts';
import { driftPathOf } from '../../../scripts/gen-unordered-paths.ts';
import {
  POSITIONAL_LIST_CLASSIFICATION,
  UNMARKED_UNORDERED_LISTS,
  measuredUnorderedPathsOf,
} from '../../../src/provisioning/positional-list-classification.js';
import { registryDriftUnorderedPaths } from '../../../src/provisioning/registry-unordered-paths.js';
import { UNORDERED_PATHS_SNAPSHOT } from '../../../src/provisioning/unordered-paths-snapshot.generated.js';
import {
  canonicalizeIdArraysDeep,
  canonicalizeTagListsDeep,
  matchesPathPrefix,
  orderSignificantIdArrayPaths,
} from '../../../src/analyzer/drift-normalize.js';

const text = readFileSync(POSITIONAL_SETS_PATH, 'utf8');
const capture = JSON.parse(text) as { types: Record<string, string[][]> };
const rows = Object.entries(POSITIONAL_LIST_CLASSIFICATION);
const unmeasured = JSON.parse(
  readFileSync(new URL('../../fixtures/positional-lists-unmeasured.json', import.meta.url), 'utf8')
) as Record<string, string[]>;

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
    expect([...verdicts].sort()).toEqual([
      'measured-kept',
      'measured-unordered',
      'order-significant',
      'unmeasured',
    ]);
  });

  it('accounts for every captured type exactly once, including types without measurements', () => {
    const types = [...Object.keys(unmeasured), ...Object.keys(POSITIONAL_LIST_CLASSIFICATION)];
    expect(types.sort()).toEqual(Object.keys(capture.types).sort());
  });

  it.each(Object.entries(capture.types))('%s decides every positional list', (type, paths) => {
    const decisions = POSITIONAL_LIST_CLASSIFICATION[type];
    const listed = decisions ? Object.keys(decisions).sort() : unmeasured[type];
    expect(listed).toEqual(paths.map(driftPathOf).sort());
    if (!decisions) {
      const declared = registryDriftUnorderedPaths(type);
      for (const path of paths) expect(declared).not.toContain(driftPathOf(path));
    }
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
        // A measurement that AWS kept the order cites it too.
        if (row.verdict === 'measured-kept') expect(row.evidence).toMatch(/#\d+/);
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

/**
 * go-to-k/cdkd#8144: a type in `UNMARKED_UNORDERED_LISTS` has every array its
 * schema leaves unmarked decided, against the committed registry
 * property-shape capture: a measured row there, or one of the decisions below.
 * Adding a type there (or a new array to a listed type's schema) fails here
 * until each of its unmarked arrays is decided.
 */
type UnmarkedDecision = 'id-sorted' | 'tag-sorted' | 'never-read';
const UNMARKED_DECISIONS: Record<string, Record<string, UnmarkedDecision>> = {
  'AWS::WAFv2::IPSet': { 'Tags[]': 'tag-sorted' },
  'AWS::EC2::PrefixList': { 'Tags[]': 'tag-sorted' },
  'AWS::ElasticLoadBalancing::LoadBalancer': {
    'Instances[]': 'id-sorted',
    'SecurityGroups[]': 'id-sorted',
    'Subnets[]': 'id-sorted',
    'Tags[]': 'tag-sorted',
    // go-to-k/cdkd#8080 (measured, us-east-1, 2026-12-12): Cloud Control's read
    // model holds both as `[]` on every policy, whatever is attached, so no
    // read can show their order. The check below only pins them positional.
    'Policies.InstancePorts[]': 'never-read',
    'Policies.LoadBalancerPorts[]': 'never-read',
  },
};

const shapeCapture = JSON.parse(
  readFileSync(new URL('../../fixtures/cfn-registry-property-shapes.json', import.meta.url), 'utf8')
) as { types: Record<string, Record<string, string>> };

/** Every array path of `type` in the capture, in the drift spelling (`A.B[]`). */
function schemaArrayPaths(type: string): string[] {
  const rows = shapeCapture.types[type] ?? {};
  return Object.entries(rows)
    .filter(([, kind]) => kind === 'array')
    .map(([path]) => driftPathOf(path.split('.').map((segment) => segment.replace(/\[\]$/, ''))))
    .sort();
}

/** A value with `leaf` at the drift path `path` (array elements one deep). */
function at(path: string, leaf: unknown): Record<string, unknown> {
  const segments = path.slice(0, -2).split('.');
  let value: unknown = leaf;
  for (let i = segments.length - 1; i >= 0; i--) {
    value = i === segments.length - 1 ? { [segments[i]!]: value } : { [segments[i]!]: [value] };
  }
  return value as Record<string, unknown>;
}

describe('unmarked unordered lists are measured and their types fully decided (go-to-k/cdkd#8144)', () => {
  const unmarked = Object.entries(UNMARKED_UNORDERED_LISTS);

  it('reads the real capture (literal floor) and holds a row', () => {
    expect(Object.keys(shapeCapture.types).length).toBeGreaterThan(1000);
    expect(unmarked.length).toBeGreaterThan(0);
  });

  it.each(unmarked)('%s: every unmarked array is a measured row or a recorded decision', (type, table) => {
    const arrays = schemaArrayPaths(type);
    expect(arrays.length).toBeGreaterThan(0);
    const decided = [...Object.keys(table), ...Object.keys(UNMARKED_DECISIONS[type] ?? {})].sort();
    expect(new Set(decided).size).toBe(decided.length);
    expect(decided).toEqual(arrays);
    // Unmarked: neither the schema snapshot nor the uniqueItems capture holds them.
    const positional = (capture.types[type] ?? []).map(driftPathOf);
    for (const path of arrays) {
      expect(UNORDERED_PATHS_SNAPSHOT.get(type) ?? []).not.toContain(path);
      expect(positional).not.toContain(path);
    }
    expect(Object.hasOwn(POSITIONAL_LIST_CLASSIFICATION, type)).toBe(false);
  });

  it.each(unmarked)('%s: each row is a dated measurement that drift compares as a set', (type, table) => {
    const declared = registryDriftUnorderedPaths(type);
    for (const [path, row] of Object.entries(table)) {
      expect(row.verdict).toBe('measured-unordered');
      expect(row.evidence).toMatch(/#\d+.*\d{4}-\d{2}-\d{2}/);
      expect(declared).toContain(path);
      expect(matchesPathPrefix(path.slice(0, -2), orderSignificantIdArrayPaths(type))).toBe(false);
    }
    expect(measuredUnorderedPathsOf(type)).toEqual(Object.keys(table));
  });

  it.each(Object.entries(UNMARKED_DECISIONS))('%s: each recorded decision holds', (type, decisions) => {
    expect(Object.hasOwn(UNMARKED_UNORDERED_LISTS, type)).toBe(true);
    for (const [path, decision] of Object.entries(decisions)) {
      if (decision === 'id-sorted') {
        // Each path's own id shape.
        const prefix = { 'Instances[]': 'i', 'SecurityGroups[]': 'sg', 'Subnets[]': 'subnet' }[path];
        expect(prefix).toBeDefined();
        const ids = [`${prefix}-0bbbbbbbbbbbbbbbb`, `${prefix}-0aaaaaaaaaaaaaaaa`];
        expect(canonicalizeIdArraysDeep(at(path, ids), orderSignificantIdArrayPaths(type))).toEqual(
          at(path, [...ids].reverse())
        );
      } else if (decision === 'tag-sorted') {
        const tags = [{ Key: 'b', Value: '1' }, { Key: 'a', Value: '2' }];
        expect(canonicalizeTagListsDeep(at(path, tags))).toEqual(at(path, [...tags].reverse()));
      } else {
        expect(registryDriftUnorderedPaths(type)).not.toContain(path);
      }
    }
  });
});
