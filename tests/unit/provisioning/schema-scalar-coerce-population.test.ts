/**
 * go-to-k/cdkd#7896, the population half: EVERY scalar path of EVERY
 * registry type the shipped table holds is driven with a value of the wrong
 * JSON type and with one CloudFormation refuses, so a change to the walk (a
 * missed array level, a nested member skipped, a kind mapped wrong) fails on
 * paths no hand-written case names.
 *
 * The bag for a path is built from the path itself: one array element per
 * `[]`, one object per member name. The table's leaves are the oracle.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PROPERTY_SCALAR_TYPES } from '../../../src/provisioning/property-scalar-types.generated.js';
import {
  NOT_COERCED,
  coerceSchemaScalars,
  type ScalarTypeTree,
} from '../../../src/provisioning/schema-scalar-coerce.js';

type Leaf = 's' | 'i' | 'n' | 'b';
const ITEMS = '[]';
/** A map's values: the bags below use the marker itself as the key, which a user's map may hold. */
const FREE = '{}';

function* leavesOf(
  tree: ScalarTypeTree,
  steps: readonly string[] = []
): Generator<[string[], Leaf]> {
  for (const [key, child] of Object.entries(tree)) {
    if (typeof child === 'string') yield [[...steps, key], child as Leaf];
    else yield* leavesOf(child, [...steps, key]);
  }
}

/** A bag holding `leaf` at `steps`; arrays take one element. */
function bagAt(steps: readonly string[], leaf: unknown): Record<string, unknown> {
  let value: unknown = leaf;
  for (let i = steps.length - 1; i >= 1; i--) {
    value = steps[i] === ITEMS ? [value] : { [steps[i]!]: value };
  }
  return { [steps[0]!]: value };
}

/** The path a refusal names: each `[]` becomes `[0]`. */
const displayPath = (steps: readonly string[]): string =>
  steps.reduce((out, s) => (s === ITEMS ? `${out}[0]` : out ? `${out}.${s}` : s), '');
const schemaPath = (steps: readonly string[]): string =>
  steps.reduce((out, s) => (s === ITEMS ? `${out}[]` : out ? `${out}.${s}` : s), '');

/** A wrong-typed input CloudFormation converts, and what it converts to. */
const CONVERTS: Record<Leaf, [unknown, unknown]> = {
  s: [42, '42'],
  i: ['7', 7],
  n: ['2.5', 2.5],
  b: ['TRUE', true],
};
/** An input CloudFormation refuses for the kind, and the type it reports. */
const REFUSES: Record<Leaf, [unknown, string]> = {
  s: [1e21, 'Integer'],
  i: ['abc', 'String'],
  n: ['abc', 'String'],
  b: ['yes', 'String'],
};

const types = [...PROPERTY_SCALAR_TYPES.keys()];

describe('every shipped scalar path converts and refuses as CloudFormation does', () => {
  // Floors: an empty or truncated table would make every loop below vacuous.
  it('the table carries the registry population, every kind present', () => {
    expect(types.length).toBeGreaterThan(1500);
    const kinds = new Set<string>();
    for (const json of PROPERTY_SCALAR_TYPES.values()) {
      for (const [, kind] of leavesOf(JSON.parse(json) as ScalarTypeTree)) kinds.add(kind);
    }
    expect([...kinds].sort()).toEqual(['b', 'i', 'n', 's']);
  });

  it('converts a wrong-typed value at every path, and refuses an unconvertible one', async () => {
    let converted = 0;
    let refused = 0;
    let arrayPaths = 0;
    let mapPaths = 0;
    const failures: string[] = [];
    for (const type of types) {
      const tree = JSON.parse(PROPERTY_SCALAR_TYPES.get(type)!) as ScalarTypeTree;
      const exempt = NOT_COERCED.get(type);
      for (const [steps, kind] of leavesOf(tree)) {
        if (exempt?.has(schemaPath(steps))) continue;
        if (steps.includes(ITEMS)) arrayPaths++;
        const [input, sent] = CONVERTS[kind];
        const ok = await coerceSchemaScalars(type, bagAt(steps, input), { tree });
        const expected = bagAt(steps, sent);
        if (JSON.stringify(ok.properties) !== JSON.stringify(expected) || ok.refusals.length) {
          failures.push(`${type} ${displayPath(steps)}: convert`);
        } else converted++;
        const [bad, found] = REFUSES[kind];
        const no = await coerceSchemaScalars(type, bagAt(steps, bad), { tree });
        if (steps.includes(FREE)) {
          mapPaths++;
          if (no.refusals.length || JSON.stringify(no.properties) !== JSON.stringify(bagAt(steps, bad))) {
            failures.push(`${type} ${displayPath(steps)}: refused inside a map`);
          }
        } else if (
          no.refusals.length !== 1 ||
          no.refusals[0]!.path !== displayPath(steps) ||
          no.refusals[0]!.found !== found
        ) {
          failures.push(`${type} ${displayPath(steps)}: refuse`);
        } else refused++;
        if (failures.length > 20) break;
      }
    }
    expect(failures).toEqual([]);
    expect(converted).toBeGreaterThan(40_000);
    expect(refused + mapPaths).toBe(converted);
    expect(mapPaths).toBeGreaterThan(900);
    expect(arrayPaths).toBeGreaterThan(5_000);
  });

  it('every NOT_COERCED path is a real table path (a stale entry would hide nothing)', async () => {
    for (const [type, paths] of NOT_COERCED) {
      const tree = JSON.parse(PROPERTY_SCALAR_TYPES.get(type)!) as ScalarTypeTree;
      const all = new Set([...leavesOf(tree)].map(([steps]) => schemaPath(steps)));
      for (const path of paths) expect(all.has(path), `${type} ${path}`).toBe(true);
    }
  });

  // The SDK-provider fixtures carry the same extractor's `propertyTypes`; the
  // registry table must type each of their single-scalar rows the same way,
  // so the providers this deploy calls directly are covered by the same rows
  // Cloud Control types get.
  it('types every SDK-provider fixture scalar row as the fixture does', () => {
    const dir = join(process.cwd(), 'tests/fixtures/cfn-schemas');
    const code: Record<string, Leaf> = { string: 's', integer: 'i', number: 'n', boolean: 'b' };
    let compared = 0;
    const mismatches: string[] = [];
    for (const file of readdirSync(dir).filter((f) => /^AWS-.*\.json$/.test(f))) {
      const fixture = JSON.parse(readFileSync(join(dir, file), 'utf8')) as {
        resourceType: string;
        propertyTypes?: Record<string, string>;
      };
      const json = PROPERTY_SCALAR_TYPES.get(fixture.resourceType);
      const table = new Map<string, Leaf>();
      if (json) {
        for (const [steps, kind] of leavesOf(JSON.parse(json) as ScalarTypeTree)) {
          table.set(schemaPath(steps), kind);
        }
      }
      for (const [path, type] of Object.entries(fixture.propertyTypes ?? {})) {
        if (!(type in code)) continue;
        compared++;
        if (table.get(path) !== code[type]) mismatches.push(`${fixture.resourceType} ${path}`);
      }
    }
    expect(compared).toBeGreaterThan(3_000);
    expect(mismatches).toEqual([]);
  });
});
