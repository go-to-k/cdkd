import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SRC, parseOrThrow, walkNodes, type Node } from '../_choke-point-sites.js';

const REPLAY = join(SRC, 'cli', 'commands', 'rollback', 'replay.ts');
const DIRECT_WRITERS = new Set(['rotateCreateTokenNonce', 'saveCreateTokenLedger']);

function directWriterCalls(text: string): string[] {
  const found: string[] = [];
  walkNodes(parseOrThrow(REPLAY, text), (node: Node) => {
    if (node.type !== 'CallExpression') return;
    const callee = node['callee'] as Node | undefined;
    if (callee?.type !== 'MemberExpression' && callee?.type !== 'StaticMemberExpression') return;
    const property = callee['property'] as Node | undefined;
    const name = property?.['name'];
    if (typeof name === 'string' && DIRECT_WRITERS.has(name)) found.push(`${name} at ${node.start}`);
  });
  return found;
}

describe('rollback ledger writes go through one writer (go-to-k/cdkd#7704)', () => {
  it('replay.ts calls no state-backend ledger writer directly', () => {
    expect(directWriterCalls(readFileSync(REPLAY, 'utf8'))).toEqual([]);
  });

  it('the scan sees a direct call (positive control) and no comment or string', () => {
    const planted = [
      'export async function f(setup: any) {',
      '  await setup.stateBackend.rotateCreateTokenNonce(s, r, ids);',
      "  // setup.stateBackend.saveCreateTokenLedger(s, r, doc) in a comment",
      "  const t = 'setup.stateBackend.rotateCreateTokenNonce(s, r, ids)';",
      '}',
    ].join('\n');
    expect(directWriterCalls(planted)).toHaveLength(1);
  });
});
