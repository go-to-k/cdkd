import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildProgram } from '../../../src/cli/program.js';

/**
 * SUBCOMMANDS is read from source text: src/cli/index.ts exports nothing and runs main() on
 * import.
 */
const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const INDEX_TS = join(REPO_ROOT, 'src', 'cli', 'index.ts');

function declaredSubcommands(): string[] {
  const src = readFileSync(INDEX_TS, 'utf-8');
  const block = /const SUBCOMMANDS = new Set\(\[([\s\S]*?)\]\)/.exec(src);
  if (!block) return [];
  return [...block[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
}

function dispatchableNames(): string[] {
  return buildProgram()
    .commands.flatMap((c) => [c.name(), ...c.aliases()])
    // `help` is filtered in case commander lists it: `cdkd help deploy` must not be reordered.
    .filter((n) => n !== 'help');
}

describe('src/cli/index.ts SUBCOMMANDS vs the real command tree', () => {
  it('parses the declaration (so a rewrite cannot make the fence vacuous)', () => {
    const declared = declaredSubcommands();
    // A backstop against a dead parser, deliberately well below the live count.
    expect(
      declared.length,
      'Could not extract SUBCOMMANDS from src/cli/index.ts. The declaration was ' +
        'probably rewritten into a shape the regex above cannot read. Update the ' +
        'extraction rather than deleting this test. The assertion below would ' +
        'still FAIL on an empty set rather than pass vacuously -- what this case ' +
        'buys is a message naming the PARSE as the cause, instead of an empty-vs-' +
        'nineteen diff that reads as if every command had been deleted.'
    ).toBeGreaterThan(10);
  });

  it('lists exactly the dispatchable command names, in both directions', () => {
    const declared = [...declaredSubcommands()].sort();
    const actual = [...dispatchableNames()].sort();
    expect(
      declared,
      'SUBCOMMANDS in src/cli/index.ts must name every dispatchable top-level ' +
        'command (and alias) and nothing else. A MISSING name silently disables ' +
        'the pre-subcommand option reorder for that command, so a global option ' +
        'written before it is REJECTED rather than forwarded ' +
        '(`cdkd --state-bucket b rollback` -> unknown option). An EXTRA name is a ' +
        'dangling entry for a command that no longer exists.'
    ).toEqual(actual);
  });
});
