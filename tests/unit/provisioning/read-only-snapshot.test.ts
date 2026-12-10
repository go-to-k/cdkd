/**
 * The committed read-only snapshot (go-to-k/cdkd#8009): every registry type's
 * `readOnlyProperties` paths, captured by the same refresh run as the
 * create-only capture, shipped as `read-only-snapshot.generated.ts`, and
 * resolved by `getReadOnlyPropertyPaths` only when the live DescribeType
 * lookup fails.
 *
 * Relations, each of which can drift on its own:
 *  - the capture holds every registry type: the create-only capture's type
 *    set, above a literal floor;
 *  - the generated module equals the capture type for type;
 *  - the capture's producer and the live resolver parse one schema alike.
 */

import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import {
  parseReadOnlyPropertyPointers,
  readOnlyPathsFromSegments,
} from '../../../src/provisioning/read-only-paths.js';
import { renderReadOnlySnapshot } from '../../../scripts/gen-property-coverage.js';
import { extractReadOnlyPropertyPaths } from '../../../scripts/refresh-cfn-schemas.mjs';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures');
const capture = (file: string): Record<string, string[][]> =>
  (JSON.parse(readFileSync(join(fixtures, file), 'utf8')) as { types: Record<string, string[][]> })
    .types;

const REGISTRY_READ_ONLY = capture('cfn-registry-read-only-paths.json');
const REGISTRY_CREATE_ONLY = capture('cfn-registry-create-only-paths.json');

describe('cfn-registry-read-only-paths.json', () => {
  it('holds every registry type: the create-only capture type set, above a literal floor', () => {
    const types = Object.keys(REGISTRY_READ_ONLY);
    // A literal floor, so a truncated capture cannot pass by shrinking both
    // captures together.
    expect(types.length).toBeGreaterThan(1900);
    expect(types.sort()).toEqual(Object.keys(REGISTRY_CREATE_ONLY).sort());
  });

  it('carries nested and array pointers (the shapes the fallback exists for)', () => {
    expect(REGISTRY_READ_ONLY['AWS::Synthetics::Canary']).toContainEqual(['Code', 'SourceLocationArn']);
    expect(REGISTRY_READ_ONLY['AWS::Athena::WorkGroup']).toContainEqual([
      'WorkGroupConfiguration',
      'EngineVersion',
      'EffectiveEngineVersion',
    ]);
    const nested = Object.values(REGISTRY_READ_ONLY).filter((paths) =>
      paths.some((p) => p.length > 1)
    );
    expect(nested.length).toBeGreaterThan(100);
  });
});

describe('read-only-snapshot.generated.ts', () => {
  it('equals the registry capture type for type', () => {
    expect([...READ_ONLY_PATHS_SNAPSHOT.keys()].sort()).toEqual(
      Object.keys(REGISTRY_READ_ONLY).sort()
    );
    const drifted = [...READ_ONLY_PATHS_SNAPSHOT]
      .filter(([type, paths]) => JSON.stringify(paths) !== JSON.stringify(REGISTRY_READ_ONLY[type]))
      .map(([type]) => type);
    expect(drifted).toEqual([]);
  });

  it('the generator REFUSES captures holding different type sets', () => {
    expect(() => renderReadOnlySnapshot({ 'AWS::A::T': [] }, {})).toThrow('AWS::A::T');
    expect(() => renderReadOnlySnapshot({}, { 'AWS::B::T': [] })).toThrow('AWS::B::T');
    expect(renderReadOnlySnapshot({ 'AWS::A::T': [] }, { 'AWS::A::T': [['Arn']] })).toContain(
      '["AWS::A::T", [["Arn"]]]'
    );
  });
});

describe('extractReadOnlyPropertyPaths (the producer)', () => {
  const pointers = [
    '/properties/Zed',
    '/properties/Endpoint/Address',
    '/properties/A~1B',
    '/properties/Rules/*/Id',
    '/properties/',
    '/notproperties/X',
  ];

  it('is the live parse, sorted, and reads back to the live answer', () => {
    const produced = extractReadOnlyPropertyPaths(JSON.stringify({ readOnlyProperties: pointers }));
    expect(produced).toEqual([['A/B'], ['Endpoint', 'Address'], ['Rules', '*', 'Id'], ['Zed']]);
    const live = readOnlyPathsFromSegments(parseReadOnlyPropertyPointers(pointers));
    const offline = readOnlyPathsFromSegments(produced);
    expect([...offline.topLevel].sort()).toEqual([...live.topLevel].sort());
    expect([...offline.paths].sort()).toEqual([...live.paths].sort());
    expect([...live.paths].sort()).toEqual(['A/B', 'Endpoint.Address', 'Zed']);
  });

  it('emits [] for a schema declaring none', () => {
    expect(extractReadOnlyPropertyPaths(JSON.stringify({}))).toEqual([]);
  });
});
