import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SETTINGS = join(repoRoot, '.claude', 'settings.json');

interface HookSpec {
  command?: string;
  if?: unknown;
}
interface HookEntry {
  matcher?: string;
  hooks?: HookSpec[];
}

function preToolUseEntries(): HookEntry[] {
  const raw = JSON.parse(readFileSync(SETTINGS, 'utf8')) as {
    hooks?: { PreToolUse?: HookEntry[] };
  };
  return raw.hooks?.PreToolUse ?? [];
}

function alternatives(matcher: string): string[] {
  return matcher
    .split('|')
    .map((a) => a.trim())
    .filter(Boolean);
}

function bashEntries(entries: HookEntry[]): HookEntry[] {
  return entries.filter((e) =>
    alternatives(e.matcher ?? '').some((a) => a === 'Bash' || a.startsWith('Bash(')),
  );
}

function gateName(spec: HookSpec): string | undefined {
  return /([a-z0-9-]+)\.sh/.exec(spec.command ?? '')?.[1];
}

describe('.claude/settings.json PreToolUse gate reachability', () => {
  it('parses the file and finds the Bash-targeting gates (floor)', () => {
    const entries = preToolUseEntries();
    expect(entries.length).toBeGreaterThanOrEqual(1);

    const bash = bashEntries(entries);
    expect(bash.length).toBeGreaterThanOrEqual(1);

    const gateCount = bash.reduce((n, e) => n + (e.hooks?.length ?? 0), 0);
    expect(gateCount).toBeGreaterThanOrEqual(7);
  });

  it('never reintroduces a per-hook `if:` condition', () => {
    // A per-hook `if:` in project settings never fires, leaving its gate inert.
    const offenders: string[] = [];
    for (const entry of preToolUseEntries()) {
      for (const spec of entry.hooks ?? []) {
        if ('if' in spec) offenders.push(`${gateName(spec) ?? spec.command} -> ${String(spec.if)}`);
      }
    }

    expect(
      offenders,
      offenders.length === 0
        ? ''
        : [
            'A PreToolUse hook carries an `if:` condition:',
            ...offenders.map((o) => `  ${o}`),
            '',
            'Two separate failures follow, both silent:',
            '  1. Project-settings hooks carrying `if:` were measured never to fire',
            '     at all (go-to-k/cdkd#1455 / go-to-k/cdkd#1476) -- the gate goes',
            '     inert while still looking registered.',
            '  2. An `if:` enumerating command forms is exactly where the sibling',
            '     bypass lived (go-to-k/cdk-real-drift#1788): a condition naming',
            '     `Bash(git commit*)` but not `Bash(cd * && git commit*)` lets the',
            '     `cd`-prefixed spelling -- the form a lane driving commands at',
            '     its own worktree naturally writes -- run UNGATED.',
            '',
            'See the "The `if:` layer is GONE" section of .claude/rules/hooks.md.',
          ].join('\n'),
    ).toEqual([]);
  });

  it('never narrows a Bash matcher to a command-specific form', () => {
    const narrowed: string[] = [];
    for (const entry of bashEntries(preToolUseEntries())) {
      for (const alt of alternatives(entry.matcher ?? '')) {
        if (alt.startsWith('Bash(')) narrowed.push(alt);
      }
    }

    expect(
      narrowed,
      narrowed.length === 0
        ? ''
        : [
            'A PreToolUse matcher was narrowed to a command-specific Bash form:',
            ...narrowed.map((n) => `  ${n}`),
            '',
            'Keep the coarse `Bash` matcher: it hands every Bash call to every gate,',
            'so each gate parses the command itself and sees every spelling.',
          ].join('\n'),
    ).toEqual([]);
  });

  it('registers the gates that must see both command spellings', () => {
    const mustBeCoarse = [
      'integ-destroy-gate',
      'integ-schema-migration-gate',
      'bughunt-clean-gate',
    ];
    expect(mustBeCoarse.length).toBeGreaterThanOrEqual(3);

    const coarseGates = new Set<string>();
    for (const entry of preToolUseEntries()) {
      if (!alternatives(entry.matcher ?? '').includes('Bash')) continue;
      for (const spec of entry.hooks ?? []) {
        const name = gateName(spec);
        if (name) coarseGates.add(name);
      }
    }

    for (const gate of mustBeCoarse) {
      expect(coarseGates, `${gate} must be registered under a coarse Bash matcher`).toContain(
        gate,
      );
    }
  });
});
