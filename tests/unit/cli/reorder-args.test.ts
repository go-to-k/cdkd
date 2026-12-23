import type { Command } from 'commander';
import { describe, expect, it } from 'vite-plus/test';
import { buildProgram } from '../../../src/cli/program.js';
import { reorderArgs, VALUE_OPTIONS } from '../../../src/cli/reorder-args.js';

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
    [
      ['--profile', 'validate'],
      ['--profile', 'validate'],
    ],
  ])('%j becomes %j', (args, expected) => {
    expect(reorder(...args)).toEqual(expected);
  });

  it('knows every option of the CLI that takes a value', () => {
    const takesValue = new Set<string>();
    const takesNone = new Set<string>();
    const walk = (command: Command): void => {
      for (const option of command.options) {
        for (const name of [option.short, option.long]) {
          if (name) (option.required ? takesValue : takesNone).add(name);
        }
      }
      command.commands.forEach(walk);
    };
    walk(buildProgram());
    expect(takesValue.size).toBeGreaterThan(20);
    expect([...VALUE_OPTIONS].sort()).toEqual(
      [...takesValue].filter((name) => !takesNone.has(name)).sort()
    );
  });
});
