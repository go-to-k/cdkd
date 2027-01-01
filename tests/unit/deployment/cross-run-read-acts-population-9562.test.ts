/**
 * The plan shows a possible stop for every step the run sends only after a cross-run identity read
 * (`CROSS_RUN_READ_ACTS`): a new caller of the read must name the arm it serves here.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { CROSS_RUN_READ_ACTS } from '../../../src/deployment/rollback-executor/plan/classify.js';

const SRC = join(import.meta.dirname, '../../../src/deployment');
const DEFINING = 'rollback-executor/cross-run-identity-skip.ts';
const CALL = /\b(skipUnlessCrossRunIdentity|crossRunIdentityBeforeSend|readsCrossRunIdentity)\s*\(/g;

/** By file calling the read: the arm of `replaySingle` it runs under, and its call sites. */
const CALLERS: Record<string, { arm: string; sites: number }> = {
  'rollback-executor/replay-single.ts': { arm: 'restore-policies', sites: 1 },
  // The put-back's read, then the revert's own.
  'rollback-executor/replay-revert.ts': { arm: 'revert', sites: 2 },
  'rollback-executor/replay-reverse-replacement.ts': { arm: 'reverse-replacement', sites: 1 },
};

function callers(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const name of readdirSync(SRC, { recursive: true, encoding: 'utf8' }) as string[]) {
    const file = name.split('\\').join('/');
    if (!file.endsWith('.ts') || file === DEFINING) continue;
    const sites = readFileSync(join(SRC, file), 'utf8').match(CALL)?.length ?? 0;
    if (sites > 0) out[file] = sites;
  }
  return out;
}

describe('the arms that read a carried copy identity (#9562)', () => {
  it('every call site of the read is listed, with its arm', () => {
    expect(callers()).toEqual(
      Object.fromEntries(Object.entries(CALLERS).map(([file, { sites }]) => [file, sites]))
    );
  });

  it("the plan's set is exactly those arms", () => {
    expect([...CROSS_RUN_READ_ACTS].sort()).toEqual(
      [...new Set(Object.values(CALLERS).map((c) => c.arm))].sort()
    );
  });
});
