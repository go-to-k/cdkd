import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/** Down-only: cut AGENTS.md text instead of raising this. Codex silently truncates past 32 KiB. */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..');

const MAX_AGENTS_MD_BYTES = 11_972;
const MAX_AGENTS_MD_LINES = 200;

describe('AGENTS.md size budget', () => {
  it('stays under the down-only whole-file ceiling', () => {
    const bytes = Buffer.byteLength(readFileSync(join(repoRoot, 'AGENTS.md'), 'utf8'), 'utf8');
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThanOrEqual(MAX_AGENTS_MD_BYTES);
  });

  it('stays under the down-only line cap', () => {
    const lines = readFileSync(join(repoRoot, 'AGENTS.md'), 'utf8').split('\n').length;
    expect(lines).toBeGreaterThan(0);
    expect(lines).toBeLessThanOrEqual(MAX_AGENTS_MD_LINES);
  });
});
