import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { MAX_STACK_TREE_DEPTH } from '../../../src/cli/commands/state-list-tree.js';

describe('state list --tree depth cap: docs match the constant', () => {
  const docPath = join(process.cwd(), 'docs', 'cli-state.md');
  const doc = readFileSync(docPath, 'utf-8');

  it('names the live cap value in every sentence that states a depth', () => {
    const stated = [...doc.matchAll(/(\d+) levels/g)].map((m) => Number(m[1]));
    // A floor, not an exact list: adding another correct sentence is a legitimate doc edit.
    expect(stated.length).toBeGreaterThanOrEqual(2);
    expect(stated.filter((v) => v !== MAX_STACK_TREE_DEPTH)).toEqual([]);
  });
});
