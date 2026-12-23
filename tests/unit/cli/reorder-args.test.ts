import type { Command } from 'commander';
import { describe, expect, it } from 'vite-plus/test';
import { buildProgram } from '../../../src/cli/program.js';
import { OPTIONAL_VALUE_OPTIONS, reorderArgs, VALUE_OPTIONS } from '../../../src/cli/reorder-args.js';

const COMMANDS = new Set(['deploy', 'import', 'validate']);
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
    [
      ['--migrate-from-cloudformation', 'validate', 'import', 'A'],
      ['import', 'A', '--migrate-from-cloudformation', 'validate'],
    ],
    [
      ['--migrate-from-cloudformation', 'validate', 'deploy'],
      ['validate', 'deploy', '--migrate-from-cloudformation'],
    ],
    [
      ['--migrate-from-cloudformation', 'import', 'import'],
      ['import', 'import', '--migrate-from-cloudformation'],
    ],
    [
      ['--migrate-from-cloudformation', 'import', 'validate'],
      ['import', 'validate', '--migrate-from-cloudformation'],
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
    const program = buildProgram();
    walk(program);
    const optional = new Map<string, Set<string>>();
    const collect = (command: Command, top: string): void => {
      for (const { long, optional: isOptional } of command.options) {
        // Its value is a URL, never a command name.
        if (!isOptional || !long || long === '--aws-emulator' || VALUE_OPTIONS.has(long)) continue;
        optional.set(long, (optional.get(long) ?? new Set()).add(top));
      }
      command.commands.forEach((child) => collect(child, top));
    };
    for (const command of program.commands) collect(command, command.name());
    expect(new Map([...optional].map(([name, tops]) => [name, [...tops]]))).toEqual(
      OPTIONAL_VALUE_OPTIONS
    );
    expect(takesValue.size).toBeGreaterThan(20);
    expect([...VALUE_OPTIONS].sort()).toEqual(
      [...takesValue].filter((name) => !takesNone.has(name)).sort()
    );
  });
});
