import { describe, it, expect } from 'vite-plus/test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Bash replaces rather than chains `trap` handlers, so a later `trap ... EXIT` silently disarms
 * the AWS teardown.
 */

const REPO_ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], {
  encoding: 'utf-8',
}).trim();

function tracked(pathspec: string): string[] {
  return execFileSync('git', ['ls-files', pathspec], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
  })
    .split('\n')
    .filter(Boolean);
}

function verifyScripts(): string[] {
  return tracked('tests/integration/*/verify.sh');
}

function hookScripts(): string[] {
  // One pathspec: git's `*` crosses `/`. `lib/testdata/` holds frozen snapshots that must not be
  // edited.
  return tracked('.claude/hooks/*.sh').filter((f) => !f.startsWith('.claude/hooks/lib/testdata/'));
}

function trapScripts(): string[] {
  return [...verifyScripts(), ...hookScripts()];
}

function trapActions(body: string, signal: string): string[] {
  const actions: string[] = [];
  for (const raw of body.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    const m = /^trap\s+(.*)$/.exec(line);
    if (!m) continue;
    const rest = m[1]!;
    const quoted = /^(?:'([^']*)'|"([^"]*)")\s*(.*)$/.exec(rest);
    const action = quoted ? (quoted[1] ?? quoted[2] ?? '') : (/^(\S+)/.exec(rest)?.[1] ?? '');
    const signals = quoted ? quoted[3]! : rest.slice(action.length);
    if (!quoted && action === '-') continue;
    if (signals.trim().split(/\s+/).includes(signal)) actions.push(action);
  }
  return actions;
}

function invoked(action: string, body: string): Set<string> {
  const BUILTINS = ['rm', 'f', 'exit', 'echo', 'true', 'false', 'set', 'e', 'u', 'then', 'fi'];
  const words = (text: string): string[] =>
    (text.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []).filter((w) => !BUILTINS.includes(w));

  const out = new Set<string>();
  for (const name of words(action)) {
    out.add(name);
    const def = new RegExp(String.raw`^${name}\s*\(\)\s*\{([\s\S]*?)^\}`, 'm').exec(body);
    if (def) for (const inner of words(def[1]!)) out.add(inner);
  }
  return out;
}

describe('a shell fixture never drops its teardown handler', () => {
  const scripts = trapScripts();

  it('finds the EXIT traps that certainly exist, including the re-installing form', () => {
    expect(scripts.length).toBeGreaterThan(50);
    // Floor each class separately: a narrowed pathspec can silently drop one while the total still
    // passes.
    const hooks = hookScripts();
    expect(verifyScripts().length).toBeGreaterThan(50);
    expect(hooks.filter((f) => f.endsWith('.test.sh')).length).toBeGreaterThan(10);
    expect(hooks.filter((f) => f.endsWith('-gate.sh')).length).toBeGreaterThan(5);
    const counts = scripts.map((p) => trapActions(readFileSync(join(REPO_ROOT, p), 'utf-8'), 'EXIT'));
    expect(counts.filter((a) => a.length > 0).length).toBeGreaterThan(20);
    expect(counts.filter((a) => a.length > 1).length).toBeGreaterThan(5);
  });

  for (const signal of ['EXIT', 'INT', 'TERM']) {
    it(`a re-installed ${signal} handler still invokes the first one's work`, () => {
      const offenders: string[] = [];
      for (const rel of scripts) {
        const actions = trapActions(readFileSync(join(REPO_ROOT, rel), 'utf-8'), signal);
        if (actions.length < 2) continue;
        const body = readFileSync(join(REPO_ROOT, rel), 'utf-8');
        // Leave the first handler unresolved: the replacement must keep the call, not mention
        // everything the callee runs.
        const first = invoked(actions[0]!, '');
        for (const later of actions.slice(1)) {
          const kept = invoked(later, body);
          const dropped = [...first].filter((fn) => !kept.has(fn));
          if (dropped.length > 0) {
            offenders.push(`${rel}: 'trap ${later} ${signal}' drops ${dropped.join(', ')}`);
          }
        }
      }

      expect(
        offenders,
        `bash REPLACES a signal handler rather than chaining it, so the LAST ` +
          `trap ... ${signal} wins and every earlier one is dead. In these fixtures ` +
          `the first is the AWS teardown, and in a hook smoke test it is the ` +
          `restore of state shared with the live worktree, so a replacement that ` +
          `does not call it leaks billable orphans or leaves fixture state behind ` +
          `on exactly the runs where cleanup matters most. ` +
          `Either call the original handler from the new one (the idiomatic ` +
          `'trap \'rm -f "\${TMP}"; cleanup\' ${signal}' form, which 16 fixtures ` +
          `already use) or put the extra work INSIDE the existing handler, ` +
          `unset-guarded since it may run before the variable is assigned.`
      ).toEqual([]);
    });
  }
});
