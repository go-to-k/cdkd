/**
 * Population-wide invariants of the nested undeclared-member pre-flight
 * (issue #7944), over EVERY closed path of EVERY enforced type rather than the
 * issue's one instance.
 *
 * - Each closed path refuses a bogus member placed there, as an object and as
 *   an array element, and nothing else in the template is nominated.
 * - The same object carrying every declared member is clean at that path.
 * - The snapshot's closed paths agree with two INDEPENDENT extractions of the
 *   same schemas in the fixtures: `propertyShapes` says an object sits there
 *   (so no scalar or map path is checked as a struct), and
 *   `nestedPropertyPaths` lists each member beneath it.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import {
  CFN_ENFORCED_NESTED_UNDECLARED_TYPES,
  enforcedClosedObjects,
  findNestedUndeclaredMembers,
} from '../../../src/provisioning/nested-undeclared-properties.js';
import { CLOSED_OBJECT_MEMBERS } from '../../../src/provisioning/closed-object-members.generated.js';

const BOGUS = 'CdkdBogusMember7944';
const FIXTURE_DIR = resolve(__dirname, '../../fixtures/cfn-schemas');

interface Fixture {
  resourceType: string;
  closedObjectMembers?: Record<string, string[]>;
  propertyShapes?: Record<string, string>;
  nestedPropertyPaths?: Record<string, string[]>;
}

const fixtures: Fixture[] = readdirSync(FIXTURE_DIR)
  .filter((f) => f.startsWith('AWS-') && f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(join(FIXTURE_DIR, f), 'utf8')) as Fixture);

/** A template value placing `leaf` at `path`, every level wrapped by `wrap`. */
function placeAt(path: string, leaf: Record<string, unknown>, wrap: (v: unknown) => unknown) {
  const segments = path.split('.');
  let value: unknown = wrap(leaf);
  for (let i = segments.length - 1; i >= 1; i--) value = wrap({ [segments[i]!]: value });
  return { [segments[0]!]: value };
}

const cases = [...CFN_ENFORCED_NESTED_UNDECLARED_TYPES].flatMap((type) =>
  [...(enforcedClosedObjects(type) ?? new Map<string, ReadonlySet<string>>())].map(
    ([path, members]) => ({ type, path, members })
  )
);

describe('every closed path of every enforced type', () => {
  it('the population is the size the measurement covered (a floor, not a count)', () => {
    // 94 types measured in #7944, 21 more in #7949.
    expect(CFN_ENFORCED_NESTED_UNDECLARED_TYPES.size).toBeGreaterThanOrEqual(115);
    expect(cases.length).toBeGreaterThanOrEqual(1340);
  });

  it('refuses a bogus member at the path, as an object and as an array element', () => {
    const wrong: string[] = [];
    for (const { type, path, members } of cases) {
      const leaf = { ...Object.fromEntries([...members].map((m) => [m, 'x'])), [BOGUS]: 'x' };
      for (const [shape, wrap] of [
        ['object', (v: unknown) => v],
        ['array', (v: unknown) => [v]],
      ] as const) {
        const found = findNestedUndeclaredMembers(type, placeAt(path, leaf, wrap), {});
        const ok =
          found.length === 1 && found[0]!.schemaPath === path && found[0]!.member === BOGUS;
        if (!ok) wrong.push(`${type} ${path} (${shape}): ${JSON.stringify(found)}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('every declared member present is clean, AWS::NoValue on the bogus member too', () => {
    const wrong: string[] = [];
    for (const { type, path, members } of cases) {
      const leaf = {
        ...Object.fromEntries([...members].map((m) => [m, 'x'])),
        [BOGUS]: { Ref: 'AWS::NoValue' },
      };
      const found = findNestedUndeclaredMembers(type, placeAt(path, leaf, (v) => v), {});
      if (found.length > 0) wrong.push(`${type} ${path}: ${JSON.stringify(found)}`);
    }
    expect(wrong).toEqual([]);
  });
});

describe('the closed-object snapshot against the fixtures other extractions', () => {
  const withSection = fixtures.filter((f) => f.closedObjectMembers !== undefined);

  it('every generated row comes from a fixture section, and back', () => {
    expect(withSection.length).toBe(CLOSED_OBJECT_MEMBERS.size);
    for (const f of withSection) {
      expect(JSON.parse(CLOSED_OBJECT_MEMBERS.get(f.resourceType)!), f.resourceType).toEqual(
        f.closedObjectMembers
      );
    }
  });

  it('propertyShapes puts an object at every closed path (never a scalar or array-only one)', () => {
    const wrong: string[] = [];
    // A legacy schema (no `handlers`) yields no `propertyShapes` at all.
    const shaped = withSection.filter((f) => f.propertyShapes !== undefined);
    expect(shaped.length).toBeGreaterThanOrEqual(115);
    for (const f of shaped) {
      // `propertyShapes` marks array elements `[]`; closed paths are array-transparent.
      const objectPaths = new Set(
        Object.entries(f.propertyShapes ?? {})
          .filter(([, kind]) => kind === 'object')
          .map(([p]) => p.replace(/\[\]/g, ''))
      );
      for (const path of Object.keys(f.closedObjectMembers!)) {
        if (!objectPaths.has(path)) wrong.push(`${f.resourceType} ${path}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('nestedPropertyPaths lists every member of every closed path', () => {
    const wrong: string[] = [];
    for (const f of withSection) {
      for (const [path, members] of Object.entries(f.closedObjectMembers!)) {
        const [top, ...rest] = path.split('.');
        const listed = new Set(f.nestedPropertyPaths?.[top!] ?? []);
        for (const m of members) {
          const rel = [...rest, m].join('.');
          if (!listed.has(rel)) wrong.push(`${f.resourceType} ${path}.${m}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});
