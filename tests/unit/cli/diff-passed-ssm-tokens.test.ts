import { describe, expect, it } from 'vite-plus/test';
import { classifyPassedSsmTokens } from '../../../src/cli/commands/diff-recursive/passed-ssm-tokens.js';

const TOKEN = '{{resolve:ssm:/example}}';

describe('a plain ssm reference that a preview meets as text', () => {
  it.each([
    ['a parameter', { In: `x-${TOKEN}` }, 1],
    ['an import from CloudFormation, where it is literal text', { In: 'other' }, 0],
  ])('from %s', async (_name, parameters, lookups) => {
    const read: string[] = [];
    const value = await classifyPassedSsmTokens(
      { Ref: 'In' },
      new Set(),
      [parameters, undefined],
      async (node) => {
        if (typeof node !== 'string') return `x-${TOKEN}`;
        read.push(node);
        return node;
      }
    );
    expect(value).toBe(`x-${TOKEN}`);
    expect(read).toEqual(Array.from({ length: lookups }, () => TOKEN));
  });
});
