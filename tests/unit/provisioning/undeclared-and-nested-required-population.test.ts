/**
 * The populations of the undeclared-property and nested-required pre-flights
 * (go-to-k/cdkd#8099): every registry type, not only the 154 schema fixtures
 * the checks read before.
 *
 * - Each population comes from a committed registry capture
 *   (`tests/fixtures/cfn-registry-{top-level-properties,closed-objects,nested-required}.json`).
 * - Every population type is MEASURED for its current capture
 *   (`tests/fixtures/cfn-undeclared-measured.json`,
 *   `tests/fixtures/cfn-nested-required-measured.json`, written by
 *   `scripts/measure-undeclared-and-nested-required.ts`). A capture refresh
 *   that adds a type, a closed path, a nested path or changes a required list
 *   fails here until it is re-measured, so nothing joins unchecked.
 * - The gates equal the measurement, and are driven per type through the
 *   finders and each entry point: the deploy pre-flight
 *   (`validateUndeclaredProperties`, the registry's
 *   `validateNestedRequiredProperties`) and `cdkd import`
 *   (`refuseImportPropertyViolations`).
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect, vi } from 'vite-plus/test';

const ROOT = resolve(__dirname, '../../..');
const readJson = <T>(path: string): T => JSON.parse(readFileSync(join(ROOT, path), 'utf8')) as T;

const propertiesCapture = readJson<{ types: Record<string, string[][]> }>(
  'tests/fixtures/cfn-registry-top-level-properties.json'
).types;

// `cdkd import` confirms a nominated key against the LIVE registry schema
// (`DescribeType`); answer from the committed capture, as the live registry
// answered when it was measured.
vi.mock('../../../src/provisioning/describe-type.js', () => ({
  describeTypeWithThrottleRetry: (type: string) =>
    Promise.resolve({
      Schema: JSON.stringify({
        typeName: type,
        properties: Object.fromEntries((propertiesCapture[type] ?? []).map((p) => [p[0], {}])),
      }),
    }),
}));

import {
  CFN_IGNORED_NESTED_UNDECLARED_TYPES,
  CFN_IGNORED_UNDECLARED_TYPES,
} from '../../../src/provisioning/undeclared-properties-measured.js';
import {
  findUndeclaredProperties,
  isUndeclaredTopLevelEnforced,
  validateUndeclaredProperties,
} from '../../../src/provisioning/undeclared-properties.js';
import {
  enforcedClosedObjects,
  findNestedUndeclaredMembers,
} from '../../../src/provisioning/nested-undeclared-properties.js';
import {
  CFN_REFUSED_UNDECLARED_TYPES,
  TOP_LEVEL_PROPERTIES,
  TOP_LEVEL_REQUIRED,
} from '../../../src/provisioning/top-level-required.generated.js';
import { CFN_REFUSED_CLOSED_OBJECT_MEMBERS } from '../../../src/provisioning/closed-object-members.generated.js';
import { CFN_REFUSED_NESTED_REQUIRED } from '../../../src/provisioning/nested-required.generated.js';
import { decodePathTrie } from '../../../src/provisioning/path-trie.js';
import {
  enforcedNestedRequired,
  findNestedRequiredViolations,
  refusedNestedRequired,
} from '../../../src/provisioning/nested-required.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { refuseImportPropertyViolations } from '../../../src/cli/commands/import/required-properties.js';
import {
  findPropertyShapeViolations,
  validatePropertyShapes,
} from '../../../src/provisioning/property-shape.js';
import {
  CFN_REFUSED_PROPERTY_SHAPES,
  PROPERTY_SHAPES,
} from '../../../src/provisioning/property-shape.generated.js';
import { probePath, wrongKindProperties } from '../../../scripts/measure-property-shape.ts';

const PROBE = 'CdkdUndeclaredProbe';

const closedCapture = readJson<{ types: Record<string, Record<string, string[]>> }>(
  'tests/fixtures/cfn-registry-closed-objects.json'
).types;
const nestedCapture = readJson<{ types: Record<string, Record<string, string[]> | null> }>(
  'tests/fixtures/cfn-registry-nested-required.json'
).types;
type UndeclaredRow = {
  refused?: boolean;
  nested?: { refused: string[]; accepted: string[] };
  unbuilt?: string[];
  notValidated?: true;
  truncated?: true;
  other?: string[];
  unrecognized?: true;
};
const undeclaredMeasured = readJson<{ types: Record<string, UndeclaredRow> }>(
  'tests/fixtures/cfn-undeclared-measured.json'
).types;
type NestedRow = {
  paths?: Record<string, { required: string[]; refused: string[] }>;
  unrecognized?: true;
  unmodelled?: true;
};
const nestedMeasured = readJson<{ types: Record<string, NestedRow> }>(
  'tests/fixtures/cfn-nested-required-measured.json'
).types;

const population = Object.keys(propertiesCapture).filter((t) => propertiesCapture[t]!.length > 0);

/** `{A: {B: leaf}}` for path `A.B` (arrays are transparent to every finder). */
const at = (path: string, leaf: Record<string, unknown>): Record<string, unknown> =>
  path
    .split('.')
    .reverse()
    .reduce<Record<string, unknown>>((inner, seg) => ({ [seg]: inner }), leaf);

/**
 * Measured refused closed paths, per type. A closed object declaring no member
 * at all is left out, as the fixture capture leaves it (the generator ships
 * only a non-empty member list).
 */
const refusedClosed = new Map(
  Object.entries(undeclaredMeasured)
    .map(([type, row]) => [
      type,
      (row.nested?.refused ?? []).filter((path) => (closedCapture[type]?.[path]?.length ?? 0) > 0),
    ] as const)
    .filter(([, paths]) => paths.length > 0)
);

/** Measured refused nested-required rows, per type. */
const refusedNested = new Map(
  Object.entries(nestedMeasured).flatMap(([type, row]) => {
    const paths = Object.entries(row.paths ?? {})
      .filter(([, cell]) => cell.refused.length > 0)
      .map(([path, cell]) => [path, [...cell.refused].sort()] as const);
    return paths.length > 0 ? [[type, new Map(paths)] as const] : [];
  })
);

describe('undeclared-property and nested-required populations (#8099)', () => {
  it('reads the whole registry, not the 154 schema fixtures (floors, so a dead parser fails)', () => {
    expect(population.length).toBeGreaterThanOrEqual(1500);
    expect(TOP_LEVEL_PROPERTIES.size).toBe(population.length);
    expect(CFN_REFUSED_UNDECLARED_TYPES.size).toBeGreaterThanOrEqual(1000);
    expect(refusedClosed.size).toBeGreaterThanOrEqual(500);
    expect(refusedNested.size).toBeGreaterThanOrEqual(500);
    for (const type of population) {
      expect(TOP_LEVEL_PROPERTIES.get(type), type).toEqual(
        propertiesCapture[type]!.map((p) => p[0]!).sort()
      );
    }
  });

  it('measures every registry type, closed path and nested path of the CURRENT captures, and nothing else', () => {
    const allTypes = Object.keys(propertiesCapture);
    expect(Object.keys(undeclaredMeasured).sort()).toEqual([...allTypes].sort());
    for (const type of allTypes) {
      const row = undeclaredMeasured[type]!;
      if (row.unrecognized) continue;
      expect(typeof row.refused, type).toBe('boolean');
      const closed = Object.keys(closedCapture[type] ?? {});
      const measuredClosed = [...(row.nested?.refused ?? []), ...(row.nested?.accepted ?? [])];
      const unbuilt = new Set(row.unbuilt ?? []);
      expect(
        [...measuredClosed].sort(),
        `${type}: closed paths changed since the measurement; re-measure`
      ).toEqual(closed.filter((p) => !unbuilt.has(p)).sort());
    }
    const nestedTypes = Object.keys(nestedCapture).filter((t) => {
      const lists = nestedCapture[t];
      return lists === null || Object.keys(lists ?? {}).length > 0;
    });
    expect(Object.keys(nestedMeasured).sort()).toEqual(nestedTypes.sort());
    for (const type of nestedTypes) {
      const row = nestedMeasured[type]!;
      const lists = nestedCapture[type];
      if (lists === null) {
        expect(row.unmodelled ?? row.unrecognized, type).toBe(true);
        continue;
      }
      if (row.unrecognized) continue;
      const unbuilt = new Set(undeclaredMeasured[type]!.unbuilt ?? []);
      const want = Object.fromEntries(
        Object.entries(lists!)
          .filter(([path]) => !unbuilt.has(path))
          .map(([path, members]) => [path, [...members].sort()])
      );
      const got = Object.fromEntries(
        Object.entries(row.paths!).map(([path, cell]) => [path, [...cell.required].sort()])
      );
      expect(got, `${type}: nested required lists changed since the measurement; re-measure`).toEqual(want);
    }
  });

  it('generates exactly the measured refusals', () => {
    const undeclared = Object.entries(undeclaredMeasured)
      .filter(([, row]) => row.refused === true)
      .map(([type]) => type)
      .sort();
    expect([...CFN_REFUSED_UNDECLARED_TYPES].sort()).toEqual(undeclared);
    expect(
      new Map(
        [...CFN_REFUSED_CLOSED_OBJECT_MEMBERS].map(([type, json]) => [
          type,
          decodePathTrie(json).map(([path]) => path).sort(),
        ])
      )
    ).toEqual(new Map([...refusedClosed].map(([type, paths]) => [type, [...paths].sort()])));
    for (const [type, json] of CFN_REFUSED_CLOSED_OBJECT_MEMBERS) {
      for (const [path, members] of decodePathTrie<string[]>(json)) {
        expect(members, `${type} ${path}`).toEqual([...closedCapture[type]![path]!].sort());
      }
    }
    expect(
      new Map([...CFN_REFUSED_NESTED_REQUIRED.keys()].map((type) => [type, refusedNestedRequired(type)]))
    ).toEqual(refusedNested);
  });

  it('records no refusal among the unparsed validation messages (a reworded refusal would hide there)', () => {
    const others = Object.values(undeclaredMeasured).flatMap((row) => row.other ?? []);
    expect(others.length).toBeGreaterThan(0);
    for (const m of others) {
      expect(m).not.toMatch(/required key|extraneous key|Required property|Unsupported property/);
    }
    // No change set reached CloudFormation's 50-error cap, and the schema walk
    // built every site (2026-12-12): a truncated or unbuilt row is unmeasured.
    expect(Object.entries(undeclaredMeasured).filter(([, r]) => r.truncated || r.unbuilt)).toEqual([]);
  });

  it('never gates a type measured to IGNORE an undeclared key', () => {
    for (const type of CFN_IGNORED_UNDECLARED_TYPES) {
      expect(isUndeclaredTopLevelEnforced(type), type).toBe(false);
    }
    for (const type of CFN_IGNORED_NESTED_UNDECLARED_TYPES) {
      expect(enforcedClosedObjects(type), type).toBeUndefined();
    }
  });

  it('refuses an undeclared top-level key on every refusing type, by the finder', () => {
    for (const type of population) {
      const found = findUndeclaredProperties(type, { [PROBE]: 'x' }, undefined);
      expect(found, type).toEqual(isUndeclaredTopLevelEnforced(type) ? [PROBE] : []);
      if (undeclaredMeasured[type]?.refused === true) expect(found, type).toEqual([PROBE]);
    }
  });

  it('refuses an undeclared member at every refused closed path, by the finder', () => {
    for (const [type, paths] of refusedClosed) {
      for (const path of paths) {
        const found = findNestedUndeclaredMembers(type, at(path, { [PROBE]: 'x' }), undefined);
        expect(
          found.map((m) => `${m.schemaPath}:${m.member}`),
          `${type} ${path}`
        ).toContain(`${path}:${PROBE}`);
      }
    }
  });

  /**
   * One template per type holding every refused path as an empty object (the
   * paths merged, so an enclosing path holds its inner ones). What each path
   * must be refused for: its refused members minus the keys the merge put in it.
   */
  const nestedTemplates = [...refusedNested].map(([type, rows], i) => {
    const properties: Record<string, unknown> = {};
    for (const path of rows.keys()) {
      let holder = properties;
      for (const seg of path.split('.')) {
        holder[seg] ??= {};
        holder = holder[seg] as Record<string, unknown>;
      }
    }
    const keysAt = (path: string): string[] =>
      Object.keys(path.split('.').reduce<Record<string, unknown>>((o, seg) => o[seg] as Record<string, unknown>, properties));
    const expected = [...rows].map(
      ([path, members]) => [path, members.filter((m) => !keysAt(path).includes(m))] as const
    );
    return { logicalId: `N${i}`, resourceType: type, properties, expected };
  });

  it('refuses every refused nested-required member, by the finder', () => {
    for (const { resourceType, properties, expected } of nestedTemplates) {
      const table = enforcedNestedRequired(resourceType);
      const found = new Map(
        findNestedRequiredViolations(resourceType, properties).map((v) => [v.path, v.missing] as const)
      );
      for (const [path, members] of expected) {
        expect(table?.get(path), `${resourceType} ${path}`).toEqual(
          expect.arrayContaining([...refusedNested.get(resourceType)!.get(path)!])
        );
        if (members.length > 0) {
          expect(found.get(path), `${resourceType} ${path}`).toEqual(expect.arrayContaining(members));
        }
      }
    }
  }, 120_000);

  const resources = population.map((type, i) => ({
    logicalId: `R${i}`,
    resourceType: type,
    properties: { [PROBE]: 'x' } as Record<string, unknown>,
  }));
  const refusedTypes = (message: string): Set<string> =>
    new Set(
      [...message.matchAll(/^ {2}- R\d+ \(([^)]+)\): propert(?:y|ies) (.+)$/gm)]
        .filter((m) => m[2] === PROBE)
        .map((m) => m[1]!)
    );
  const expectedTypes = new Set(population.filter((type) => isUndeclaredTopLevelEnforced(type)));

  it('refuses every refusing type through the deploy pre-flight', async () => {
    const live = (type: string) =>
      Promise.resolve(new Set((propertiesCapture[type] ?? []).map((p) => p[0]!)));
    await expect(
      validateUndeclaredProperties(resources, undefined, new Set(), live, undefined, () =>
        Promise.resolve(undefined)
      )
    ).rejects.toThrow(/declare a property their type does not have/);
    let message = '';
    try {
      await validateUndeclaredProperties(resources, undefined, new Set(), live, undefined, () =>
        Promise.resolve(undefined)
      );
    } catch (error) {
      message = (error as Error).message;
    }
    expect(refusedTypes(message)).toEqual(expectedTypes);
  });

  it('refuses every refusing type through cdkd import', async () => {
    let message = '';
    try {
      await refuseImportPropertyViolations(
        resources.map(({ logicalId, resourceType }) => ({
          logicalId,
          // Every required property declared, so the top-level `required`
          // check (run first) lets the undeclared one speak for each type.
          resource: {
            Type: resourceType,
            Properties: {
              ...Object.fromEntries((TOP_LEVEL_REQUIRED.get(resourceType) ?? []).map((p) => [p, 'x'])),
              [PROBE]: 'x',
            },
          },
        })),
        undefined,
        'nothing was recorded'
      );
    } catch (error) {
      message = (error as Error).message;
    }
    expect(refusedTypes(message)).toEqual(expectedTypes);
  });

  it('refuses every refused nested-required member through the deploy pre-flight', () => {
    const registry = new ProviderRegistry();
    (registry as unknown as { logger: Record<string, unknown> }).logger = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    };
    let message = '';
    try {
      registry.validateNestedRequiredProperties(nestedTemplates);
    } catch (error) {
      message = (error as Error).message;
    }
    const lines = new Map(
      [...message.matchAll(/^ {2}- (N\d+) \([^)]+\): (\S+) is missing required members? (.+)$/gm)].map(
        (m) => [`${m[1]} ${m[2]}`, m[3]!.split(', ')] as const
      )
    );
    for (const { logicalId, resourceType, expected } of nestedTemplates) {
      for (const [path, members] of expected) {
        if (members.length === 0) continue;
        expect(lines.get(`${logicalId} ${path}`), `${resourceType} ${path}`).toEqual(
          expect.arrayContaining(members)
        );
      }
    }
  }, 120_000);
});

describe('property-shape population (#8099)', () => {
  const shapesCapture = readJson<{ types: Record<string, Record<string, string>> }>(
    'tests/fixtures/cfn-registry-property-shapes.json'
  ).types;
  type ShapeRow = { path?: string; expected?: 'array' | 'object'; refused?: boolean; unrecognized?: true };
  const measured = readJson<{ types: Record<string, ShapeRow> }>(
    'tests/fixtures/cfn-property-shape-measured.json'
  ).types;
  const shapePopulation = Object.keys(shapesCapture).filter((t) => probePath(shapesCapture[t]!) !== undefined);

  it('measures every registry type with a fixed-kind path at a path the CURRENT capture still holds', () => {
    expect(shapePopulation.length).toBeGreaterThanOrEqual(1400);
    expect(Object.keys(measured).sort()).toEqual([...shapePopulation].sort());
    for (const type of shapePopulation) {
      const row = measured[type]!;
      if (row.unrecognized) continue;
      expect(shapesCapture[type]![row.path!], `${type}: the probed path changed; re-measure`).toBe(row.expected);
    }
  });

  it('gates the fixture types as before, plus exactly the measured-refusing registry types', () => {
    const refusing = shapePopulation.filter((t) => measured[t]!.refused === true && !PROPERTY_SHAPES.has(t));
    expect([...CFN_REFUSED_PROPERTY_SHAPES.keys()].sort()).toEqual(refusing.sort());
    expect(CFN_REFUSED_PROPERTY_SHAPES.size).toBeGreaterThanOrEqual(500);
    for (const [type, json] of CFN_REFUSED_PROPERTY_SHAPES) {
      expect(Object.fromEntries(decodePathTrie(json)), type).toEqual(
        Object.fromEntries(Object.entries(shapesCapture[type]!).filter(([, k]) => k === 'array' || k === 'object'))
      );
    }
  });

  const gated = (type: string): boolean => PROPERTY_SHAPES.has(type) || measured[type]?.refused === true;
  const probes = shapePopulation
    .filter((type) => !measured[type]!.unrecognized)
    .map((type, i) => {
      const { path, expected } = measured[type]!;
      return { logicalId: `S${i}`, resourceType: type, path: path!, properties: wrongKindProperties(path!, expected!) };
    });

  it('refuses the measured wrong kind on every gated type, and on no other, by the finder', () => {
    for (const { resourceType, path, properties } of probes) {
      const found = findPropertyShapeViolations(resourceType, properties).map((v) => v.path.replace(/\[\d+\]/g, '[]'));
      if (gated(resourceType)) expect(found, resourceType).toContain(path);
      else expect(found, resourceType).toEqual([]);
    }
  });

  it('refuses every gated type through the deploy pre-flight', () => {
    let message = '';
    try {
      validatePropertyShapes(probes);
    } catch (error) {
      message = (error as Error).message;
    }
    const refused = new Set([...message.matchAll(/^ {2}- S\d+ \(([^)]+)\):/gm)].map((m) => m[1]!));
    expect(refused).toEqual(new Set(probes.map((p) => p.resourceType).filter(gated)));
  });
});
