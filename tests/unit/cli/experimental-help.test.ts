import { describe, expect, it } from 'vite-plus/test';
import type { Command } from 'commander';
import { buildProgram } from '../../../src/cli/program.js';

/** `--help` marks what docs/public-contract.md lists as experimental. */
const MARK = 'Experimental. ';

function walk(cmd: Command, path: string[] = []): { path: string; cmd: Command }[] {
  return cmd.commands.flatMap((sub) => {
    const subPath = [...path, sub.name()];
    return [{ path: subPath.join(' '), cmd: sub }, ...walk(sub, subPath)];
  });
}

describe('experimental marks in --help', () => {
  const program = buildProgram();
  const all = walk(program);

  it('marks exactly the experimental commands, at the start of the description', () => {
    const marked = all.filter(({ cmd }) => cmd.description().startsWith(MARK)).map((c) => c.path);
    expect(marked.sort()).toEqual(['diagnose', 'gc', 'orphan', 'publish-assets', 'refactor', 'validate']);
  });

  it('shows the mark in the top-level command list', () => {
    const help = program.helpInformation();
    for (const name of ['diagnose', 'gc', 'orphan', 'publish-assets', 'refactor', 'validate']) {
      expect(help).toMatch(new RegExp(`^  ${name} .*Experimental\\.`, 'm'));
    }
  });

  it('marks --aws-emulator once on every command that has it, cdkd local included', () => {
    const options = all.flatMap(({ path, cmd }) =>
      cmd.options
        .filter((o) => o.long === '--aws-emulator')
        .map((o) => ({ path, description: o.description }))
    );
    const paths = options.map((o) => o.path);
    expect(paths).toEqual(expect.arrayContaining(['deploy', 'state list', 'local invoke']));
    for (const { path, description } of options) {
      expect(description.split('Experimental.').length - 1, path).toBe(1);
      expect(description.startsWith(MARK), path).toBe(true);
    }
  });

  it.each(['deploy', 'state list', 'local invoke'])('prints the option mark in %s --help', (path) => {
    const { cmd } = all.find((c) => c.path === path)!;
    expect(cmd.helpInformation()).toMatch(/--aws-emulator \[url\]\s+Experimental\. /);
  });
});
