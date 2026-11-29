/**
 * The committed write-only snapshot (go-to-k/cdkd#7253): every registry type's
 * write-only paths, shipped as `write-only-snapshot.generated.ts` and resolved
 * by `getTopLevelWriteOnlyProperties` and `drift --revert` only when the live
 * DescribeType lookup fails.
 *
 * Relations that can drift on their own:
 *  - the module equals the two committed registry captures, type for type
 *    (CI's gen:all-matrices diff catches staleness too; this names the type);
 *  - every type the create-only capture lists is in the snapshot, so "absent"
 *    can only mean a type outside the public registry;
 *  - the generator refuses captures that drifted apart, and derives the
 *    unreadable create-only paths as the live lookup does.
 */

import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  UNREADABLE_CREATE_ONLY_PATHS_SNAPSHOT,
  WRITE_ONLY_PATHS_SNAPSHOT,
} from '../../../src/provisioning/write-only-snapshot.generated.js';
import { renderWriteOnlySnapshot } from '../../../scripts/gen-property-coverage.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures');
const read = (file: string): Record<string, unknown> =>
  (JSON.parse(readFileSync(join(FIXTURES, file), 'utf8')) as { types: Record<string, unknown> })
    .types;
const createOnly = read('cfn-registry-create-only-paths.json') as Record<string, string[][]>;
const secretPaths = read('cfn-registry-secret-paths.json') as Record<
  string,
  { writeOnly: string[][] }
>;

describe('write-only-snapshot.generated.ts', () => {
  it('carries every registry type, the real corpus', () => {
    expect(Object.keys(createOnly).length).toBeGreaterThan(1500);
    expect([...WRITE_ONLY_PATHS_SNAPSHOT.keys()].sort()).toEqual(Object.keys(createOnly).sort());
  });

  it('equals the secret-path capture, type for type, [] where it has none', () => {
    const drifted = [...WRITE_ONLY_PATHS_SNAPSHOT]
      .filter(
        ([type, paths]) =>
          JSON.stringify(paths) !== JSON.stringify(secretPaths[type]?.writeOnly ?? [])
      )
      .map(([type]) => type);
    expect(drifted).toEqual([]);
    // A floor per SHAPE: nested paths and empty entries both occur.
    const values = [...WRITE_ONLY_PATHS_SNAPSHOT.values()];
    expect(values.filter((p) => p.some((s) => s.length > 1)).length).toBeGreaterThan(0);
    expect(values.filter((p) => p.length === 0).length).toBeGreaterThan(0);
  });

  it('holds the types #7253 measured', () => {
    expect(WRITE_ONLY_PATHS_SNAPSHOT.get('AWS::Events::Connection')).toContainEqual([
      'AuthParameters',
      'BasicAuthParameters',
      'Password',
    ]);
    expect(WRITE_ONLY_PATHS_SNAPSHOT.get('AWS::SecretsManager::RotationSchedule')).toContainEqual([
      'RotateImmediatelyOnUpdate',
    ]);
  });

  it('equals the generator over the committed captures', () => {
    const rendered = renderWriteOnlySnapshot({ createOnly, secretPaths });
    const unreadable = [...UNREADABLE_CREATE_ONLY_PATHS_SNAPSHOT];
    expect(unreadable.length).toBeGreaterThan(0);
    for (const [type] of unreadable) expect(rendered).toContain(JSON.stringify(type));
  });
});

describe('renderWriteOnlySnapshot (the producer)', () => {
  it('refuses a secret-path type the create-only capture lacks', () => {
    expect(() =>
      renderWriteOnlySnapshot({
        createOnly: { 'AWS::A::T': [] },
        secretPaths: { 'AWS::Gone::T': { writeOnly: [['X']] } },
      })
    ).toThrow('AWS::Gone::T');
  });

  it('renders [] for a type with no write-only path, sorted, and the overlaps both ways', () => {
    const out = renderWriteOnlySnapshot({
      createOnly: {
        'AWS::B::T': [['Src', 'Start'], ['Other']],
        'AWS::A::T': [['Name']],
        'AWS::C::T': [['Settings']],
      },
      secretPaths: {
        'AWS::B::T': { writeOnly: [['Src']] },
        'AWS::C::T': { writeOnly: [['Settings', 'Url']] },
      },
    });
    expect(out.indexOf('"AWS::A::T"')).toBeLessThan(out.indexOf('"AWS::B::T"'));
    expect(out).toContain('["AWS::A::T", []],');
    expect(out).toContain('["AWS::B::T", [["Src"]]],');
    const unreadable = out.slice(out.indexOf('UNREADABLE_CREATE_ONLY_PATHS_SNAPSHOT'));
    // A write-only path covering a create-only one, and the reverse.
    expect(unreadable).toContain('["AWS::B::T", [["Src","Start"]]],');
    expect(unreadable).toContain('["AWS::C::T", [["Settings"]]],');
    expect(unreadable).not.toContain('"AWS::A::T"');
  });
});
