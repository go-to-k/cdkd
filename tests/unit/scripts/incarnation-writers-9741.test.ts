/**
 * go-to-k/cdkd#9741 ratchet: a re-create token is minted only where a reversal re-creates a copy,
 * and read only through the accessor that binds it to the record's id. A new writer that mints, or
 * a reader that trusts the field without that binding, must be added here on purpose.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import fc from 'fast-check';
import {
  recreatedTokenOf,
  withBoundTokens,
  withMintedIncarnation,
} from '../../../src/types/state/incarnation.js';

const SRC = join(import.meta.dirname, '../../../src');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith('.ts') ? [path] : [];
  });
}

const files = sources(SRC).map((path) => ({
  path: relative(SRC, path),
  text: readFileSync(path, 'utf8'),
}));

const holding = (pattern: RegExp) =>
  files.filter((f) => pattern.test(f.text)).map((f) => f.path).sort();

describe('re-create token writers and readers (#9741)', () => {
  it('the sources were read', () => {
    expect(files.length).toBeGreaterThan(500);
    expect(holding(/\bincarnation\b/)).toContain('types/state/incarnation.ts');
  });

  it('only the two reversal re-creates mint a token', () => {
    expect(holding(/withMintedIncarnation\(/)).toEqual([
      'deployment/rollback-executor/replay-failed-replaced-deleted.ts',
      'deployment/rollback-executor/replay-reverse-replacement/finish.ts',
      'types/state/incarnation.ts',
    ]);
  });

  it('no file outside the accessor module reads the field by name', () => {
    expect(holding(/\.incarnation\b|\bincarnation\s*[:?]/)).toEqual([
      'types/state/incarnation.ts',
      'types/state/resource-state.ts',
    ]);
  });

  it('a save keeps a token only while it names the record id, whatever writer changed the id', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 6 }),
        fc.string({ minLength: 1, maxLength: 6 }),
        (minted, now) => {
          const record = {
            ...withMintedIncarnation(
              {
                physicalId: minted,
                resourceType: 'AWS::SNS::Topic',
                properties: {},
                attributes: {},
                dependencies: [],
              },
              'from'
            ),
            physicalId: now,
          };
          const saved = withBoundTokens({ resources: { T: record } }).resources.T;
          if (minted === now) expect(recreatedTokenOf(saved)).toBeDefined();
          else expect('incarnation' in saved).toBe(false);
        }
      )
    );
  });
});
