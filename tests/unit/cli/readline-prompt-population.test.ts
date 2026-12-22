import { describe, it, expect } from 'vite-plus/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, sep } from 'node:path';
import { stateSourceRelPaths } from './_state-source.js';

/**
 * New prompts must use `confirmOrRefuse`; this scan cannot see an aliased `createInterface`
 * import.
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SRC_ROOT = join(REPO_ROOT, 'src');

const CREATE_INTERFACE = /^(?![ \t]*(?:\*|\/\/)).*?(?<![\w.$])(?:\w+\.)*createInterface\s*\(/gm;

const EXPECTED: Readonly<Record<string, { readonly sites: number; readonly why: string }>> = {
  'src/cli/commands/confirm-prompt.ts': {
    sites: 2,
    why:
      'THE shared helpers. `confirmOrRefuse` carries issue #2275\'s guard; ' +
      '`promptYesNo` is the deliberate default-YES carve-out whose only caller ' +
      '(`deploy/command.ts`) short-circuits on a non-TTY before reaching it.',
  },
  'src/cli/commands/destroy-runner/preflight.ts': {
    sites: 1,
    why:
      'The issue #2259 per-stack destroy prompt. Keeps its own inline guard: it ' +
      'has a default-YES bare form alongside a default-NO --remove-protection ' +
      'form, and it sits in the integ-destroy gate scope, so ' +
      'folding it would buy a real-AWS run for a pure refactor.',
  },
  'src/cli/commands/gc/candidates.ts': {
    sites: 1,
    why: 'Pre-existing guarded prompt (`process.stdin.isTTY` + NON_INTERACTIVE_CONFIRM).',
  },
  'src/cli/commands/bootstrap-destroy.ts': {
    sites: 1,
    why: 'Pre-existing guarded prompt (`process.stdin.isTTY` + NON_INTERACTIVE_CONFIRM).',
  },
  'src/cli/commands/recreate-confirm-prompt.ts': {
    sites: 1,
    why: 'Pre-existing guarded prompt (`process.stdin.isTTY`, throws a bare Error).',
  },
  'src/cli/commands/prefix-migration-check.ts': {
    sites: 1,
    why: 'Pre-existing guarded prompt (`process.stdin.isTTY`, throws a bare Error).',
  },
  'src/cli/commands/local-invoke-agentcore/event-input.ts': {
    sites: 1,
    why:
      'NOT a confirmation prompt: a line reader over stdin for the interactive ' +
      'AgentCore session, entered only when `process.stdin.isTTY === true`.',
  },
};

const FOLDED_FILES: readonly string[] = [
  'src/cli/commands/rollback/render.ts',
  'src/cli/commands/orphan.ts',
  'src/cli/commands/import/import-one.ts',
  'src/cli/commands/export/command-helpers.ts',
  'src/cli/commands/drift/plan.ts',
  'src/cli/commands/retire-cfn-stack/prepare.ts',
  'src/cli/commands/state-migrate.ts',
];

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walkTsFiles(full, out);
    } else if (entry.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

function scanPopulation(): Record<string, number> {
  const found: Record<string, number> = {};
  for (const file of walkTsFiles(SRC_ROOT)) {
    const matches = readFileSync(file, 'utf-8').match(CREATE_INTERFACE);
    if (matches && matches.length > 0) {
      found[relative(REPO_ROOT, file).split(sep).join('/')] = matches.length;
    }
  }
  return found;
}

describe('readline interface population (issue #2275)', () => {
  it('every construction site in src/ is listed here with a reason', () => {
    const actual = scanPopulation();
    const expectedCounts = Object.fromEntries(
      Object.entries(EXPECTED).map(([path, entry]) => [path, entry.sites])
    );

    expect(actual).toEqual(expectedCounts);
  });

  it('holds a LITERAL total, so the table shrinking is visible on its own', () => {
    // Literal totals on purpose: ones derived from `EXPECTED` would shrink along with it.
    const actual = scanPopulation();
    expect(Object.values(actual).reduce((a, b) => a + b, 0)).toBe(8);
    expect(Object.keys(EXPECTED)).toHaveLength(7);
  });

  it('none of the seven fully-folded files constructs an interface any more', () => {
    const actual = scanPopulation();
    for (const path of FOLDED_FILES) {
      expect(actual[path], `${path} constructs a readline interface again`).toBeUndefined();
    }
    const stateFiles = stateSourceRelPaths();
    expect(stateFiles).toContain('src/cli/commands/state.ts');
    expect(stateFiles.length).toBeGreaterThan(1);
    for (const path of stateFiles) {
      expect(actual[path], `${path} constructs a readline interface again`).toBeUndefined();
    }
  });

  it('every folded site imports the shared guarded helper instead', () => {
    for (const path of [
      ...FOLDED_FILES,
      'src/cli/commands/state/orphan.ts',
      'src/cli/commands/state/refresh-observed.ts',
    ]) {
      const text = readFileSync(join(REPO_ROOT, path), 'utf-8');
      const spec = /^src\/cli\/commands\/(drift|export|import|retire-cfn-stack|rollback|state)\//.test(path)
        ? '../confirm-prompt.js'
        : './confirm-prompt.js';
      expect(text, `${path} no longer routes through confirmOrRefuse`).toContain(
        `import { confirmOrRefuse } from '${spec}';`
      );
    }
  });
});
