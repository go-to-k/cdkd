import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import {
  UNMEASURED_PROTECTION_PATHS,
  UNREVIEWED_HELD_KEY_TYPES,
  POSSIBLY_STATEFUL_TYPES,
} from '../../../src/provisioning/unreviewed-safety.generated.js';
import {
  isStatefulRecreateTargetForReplace,
  isStatefulRecreateTargetSync,
  renderStatefulReason,
  STATEFUL_TYPES,
} from '../../../src/provisioning/stateful-types.js';

function lines(name: string): string[] {
  const file = new URL(`../../../scripts/${name}-baseline.txt`, import.meta.url);
  return readFileSync(file, 'utf8').split(/\r?\n/).map((row) => row.trim())
    .filter((row) => row && !row.startsWith('#'));
}

describe('runtime safety follows the remaining baseline rows (#8310)', () => {
  it('guards every GUARD verdict without claiming measured data loss', () => {
    const candidates = readFileSync(
      new URL('../../../scripts/stateful-replacement-verdicts.tsv', import.meta.url),
      'utf8'
    )
      .split(/\r?\n/)
      .map((row) => row.split('\t'))
      .filter((row) => row[1] === 'GUARD')
      .map((row) => row[0]!);
    expect(candidates.length).toBeGreaterThanOrEqual(100);
    expect(POSSIBLY_STATEFUL_TYPES).toEqual(new Set(candidates));
    for (const type of candidates) {
      expect(STATEFUL_TYPES.has(type), type).toBe(false);
      expect(isStatefulRecreateTargetSync(type, {}, undefined), type).toBe('possible');
      expect(isStatefulRecreateTargetForReplace(type, undefined, {}), type).toBe('possible');
    }
    expect(renderStatefulReason('possible')).toContain('may lose data');
    expect(isStatefulRecreateTargetForReplace('AWS::IAM::Role', {}, undefined)).toBeNull();
    expect(isStatefulRecreateTargetSync('AWS::EFS::FileSystem', {}, undefined)).toBe('always');
  });

  it('carries the registry identifier in order for each unreviewed create', () => {
    const file = new URL('../../fixtures/cfn-primary-identifiers.json', import.meta.url);
    const { primaryIdentifiers } = JSON.parse(readFileSync(file, 'utf8')) as {
      primaryIdentifiers: Record<string, string[]>;
    };
    const expected = lines('held-key-creates-unreviewed').map((type) => [type, primaryIdentifiers[type] ?? []]);
    expect([...UNREVIEWED_HELD_KEY_TYPES]).toEqual(expected);
  });

  it('includes every protection path and drops paths as they are measured', () => {
    const paths = [...UNMEASURED_PROTECTION_PATHS].flatMap(([type, keys]) =>
      keys.map((key) => `${type} ${key}`)
    );
    expect(paths.sort()).toEqual(lines('protection-flag-unmeasured').sort());
  });
});
