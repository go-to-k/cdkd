import { describe, expect, it } from 'vite-plus/test';
import { reorderArgs } from '../../../src/cli/reorder-args.js';

const COMMANDS = new Set(['deploy', 'validate']);
const reorder = (...args: string[]): string[] =>
  reorderArgs(['node', 'cdkd', ...args], COMMANDS).slice(2);

describe('reorderArgs', () => {
  it.each([
    [
      ['--verbose', 'deploy', 'A'],
      ['deploy', 'A', '--verbose'],
    ],
    [
      ['--profile', 'validate', 'deploy', 'A'],
      ['deploy', 'A', '--profile', 'validate'],
    ],
    [
      ['--profile', 'p', 'validate', 'A'],
      ['validate', 'A', '--profile', 'p'],
    ],
    [
      ['deploy', 'validate'],
      ['deploy', 'validate'],
    ],
    [['--profile', 'validate'], ['--profile', 'validate']],
  ])('%j becomes %j', (args, expected) => {
    expect(reorder(...args)).toEqual(expected);
  });
});
