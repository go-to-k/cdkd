/**
 * The committed create-only snapshot (issue #3718): the fixtures'
 * `createOnlyPropertyPaths`, shipped as `create-only-snapshot.generated.ts` and
 * resolved by `getCreateOnlyPropertyPaths` only when the live DescribeType
 * lookup fails.
 *
 * Since go-to-k/cdkd#8007 the snapshot is built from the every-type registry
 * capture (`cfn-registry-create-only-paths.json`), with the fixtures filling a
 * type it lacks and required to agree with it on the rest.
 *
 * Relations, each of which can drift on its own:
 *  - every fixture carries the field (a fixture without it would silently
 *    fall back to "no create-only properties" at runtime);
 *  - its top-level projection equals the older `createOnlyProperties` field,
 *    so the two captures of one schema cannot disagree;
 *  - the generated module holds every registry type and equals its sources
 *    (CI's gen:all-matrices diff catches staleness too; this names the type
 *    that drifted).
 */

import { describe, it, expect } from 'vite-plus/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { parseCreateOnlyPropertyPointers } from '../../../src/provisioning/create-only-paths.js';
import { renderCreateOnlySnapshot } from '../../../scripts/gen-property-coverage.js';
import { extractCreateOnlyPropertyPaths } from '../../../scripts/refresh-cfn-schemas.mjs';

const FIXTURES_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../fixtures/cfn-schemas'
);

interface Fixture {
  resourceType: string;
  createOnlyProperties: string[];
  createOnlyPropertyPaths?: unknown;
}

const fixtures: Array<{ file: string; fixture: Fixture }> = readdirSync(FIXTURES_DIR)
  .filter((f) => f.endsWith('.json') && !f.startsWith('_'))
  .map((file) => ({
    file,
    fixture: JSON.parse(readFileSync(join(FIXTURES_DIR, file), 'utf8')) as Fixture,
  }));

describe('fixture createOnlyPropertyPaths', () => {
  it('reads the real corpus, including nested paths', () => {
    expect(fixtures.length, 'the fixtures path is wrong').toBeGreaterThan(100);
    const nested = fixtures.filter(({ fixture }) =>
      (fixture.createOnlyPropertyPaths as string[][] | undefined)?.some((p) => p.length > 1)
    );
    // A floor per SHAPE: a corpus with no nested path could not show the field
    // carries more than `createOnlyProperties` does.
    expect(nested.length).toBeGreaterThan(0);
  });

  it('every fixture carries it as an array of non-empty string paths', () => {
    const bad = fixtures
      .filter(({ fixture }) => {
        const paths = fixture.createOnlyPropertyPaths;
        return (
          !Array.isArray(paths) ||
          !paths.every(
            (p) =>
              Array.isArray(p) &&
              p.length > 0 &&
              p.every((s) => typeof s === 'string' && s.length > 0)
          )
        );
      })
      .map(({ file }) => file);
    expect(bad).toEqual([]);
  });

  it('its top-level projection equals createOnlyProperties', () => {
    const mismatched = fixtures
      .filter(({ fixture }) => {
        const topLevel = (fixture.createOnlyPropertyPaths as string[][])
          .filter((p) => p.length === 1)
          .map((p) => p[0]!)
          .sort();
        return JSON.stringify(topLevel) !== JSON.stringify([...fixture.createOnlyProperties].sort());
      })
      .map(({ file }) => file);
    expect(mismatched).toEqual([]);
  });
});

describe('extractCreateOnlyPropertyPaths (the producer)', () => {
  it('is the live parse, sorted — nested pointers kept, escapes decoded', () => {
    const pointers = [
      '/properties/Zed',
      '/properties/Foo/Bar',
      '/properties/A~1B',
      '/properties/Foo',
      '/notproperties/X',
    ];
    const produced = extractCreateOnlyPropertyPaths(
      JSON.stringify({ createOnlyProperties: pointers })
    );
    expect(produced).toEqual([['A/B'], ['Foo'], ['Foo', 'Bar'], ['Zed']]);
    // Same SET as the runtime parser, only the order differs.
    expect([...produced].map((p) => p.join('\0')).sort()).toEqual(
      parseCreateOnlyPropertyPointers(pointers)
        .map((p) => p.join('\0'))
        .sort()
    );
  });

  it('emits [] for a schema declaring none', () => {
    expect(extractCreateOnlyPropertyPaths(JSON.stringify({}))).toEqual([]);
  });
});

const REGISTRY_CREATE_ONLY = (
  JSON.parse(
    readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        '../../fixtures/cfn-registry-create-only-paths.json'
      ),
      'utf8'
    )
  ) as { types: Record<string, string[][]> }
).types;

const fixtureOf = (resourceType: string, paths?: string[][]) => ({
  file: `${resourceType.replace(/::/g, '-')}.json`,
  fixture: {
    resourceType,
    generatedAt: '2026-01-01',
    properties: [],
    readOnlyProperties: [],
    ...(paths === undefined ? {} : { createOnlyPropertyPaths: paths }),
  },
});

const setKey = (paths: unknown): string =>
  JSON.stringify((paths as string[][]).map((p) => JSON.stringify(p)).sort());

describe('create-only-snapshot.generated.ts', () => {
  // go-to-k/cdkd#8007: the fallback must know EVERY registry type, not only the
  // ones with a schema fixture — a type it lacks reads as "no create-only
  // property" when DescribeType fails, and a replacement previews in place.
  it('holds every registry type, plus each fixture type the capture lacks', () => {
    const registryTypes = Object.keys(REGISTRY_CREATE_ONLY);
    // A literal floor, so a truncated capture cannot pass by shrinking both
    // sides together.
    expect(registryTypes.length).toBeGreaterThan(1900);
    const expected = new Set([...registryTypes, ...fixtures.map(({ fixture }) => fixture.resourceType)]);
    expect([...CREATE_ONLY_PATHS_SNAPSHOT.keys()].sort()).toEqual([...expected].sort());
  });

  it('equals the registry capture type for type, and every fixture agrees with it', () => {
    const fixturePaths = new Map(
      fixtures.map(({ fixture }) => [fixture.resourceType, fixture.createOnlyPropertyPaths])
    );
    const drifted = [...CREATE_ONLY_PATHS_SNAPSHOT]
      .filter(
        ([type, paths]) =>
          JSON.stringify(paths) !==
          JSON.stringify(REGISTRY_CREATE_ONLY[type] ?? fixturePaths.get(type))
      )
      .map(([type]) => type);
    expect(drifted).toEqual([]);
    const disagreeing = [...fixturePaths]
      .filter(
        ([type, paths]) =>
          REGISTRY_CREATE_ONLY[type] !== undefined &&
          setKey(REGISTRY_CREATE_ONLY[type]) !== setKey(paths)
      )
      .map(([type]) => type);
    expect(disagreeing).toEqual([]);
  });

  it('serves a fixture-less Cloud Control type (the #8007 repro type)', () => {
    expect(fixtures.some(({ fixture }) => fixture.resourceType === 'AWS::Events::EventBusPolicy')).toBe(
      false
    );
    expect(CREATE_ONLY_PATHS_SNAPSHOT.get('AWS::Events::EventBusPolicy')).toEqual([
      ['EventBusName'],
      ['StatementId'],
    ]);
  });

  it('the generator REFUSES a fixture without the field rather than skipping it', () => {
    expect(() => renderCreateOnlySnapshot([fixtureOf('AWS::Old::Type')], {})).toThrow(
      'AWS-Old-Type.json'
    );
  });

  it('the generator REFUSES a fixture that disagrees with the registry capture', () => {
    expect(() =>
      renderCreateOnlySnapshot([fixtureOf('AWS::A::T', [['X']])], { 'AWS::A::T': [['Y']] })
    ).toThrow('AWS::A::T');
    // Order alone is no disagreement.
    expect(() =>
      renderCreateOnlySnapshot([fixtureOf('AWS::A::T', [['X'], ['Y']])], {
        'AWS::A::T': [['Y'], ['X']],
      })
    ).not.toThrow();
  });

  it('the generator renders registry-only, fixture-only, nested and empty entries, sorted', () => {
    const out = renderCreateOnlySnapshot([fixtureOf('AWS::C::FixtureOnly', [['F']])], {
      'AWS::B::T': [['X', 'Y']],
      'AWS::A::T': [],
    });
    expect(out).toContain('["AWS::B::T", [["X","Y"]]],');
    expect(out).toContain('["AWS::A::T", []],');
    expect(out).toContain('["AWS::C::FixtureOnly", [["F"]]],');
    expect(out.indexOf('"AWS::A::T"')).toBeLessThan(out.indexOf('"AWS::B::T"'));
    expect(out.indexOf('"AWS::B::T"')).toBeLessThan(out.indexOf('"AWS::C::FixtureOnly"'));
  });
});
