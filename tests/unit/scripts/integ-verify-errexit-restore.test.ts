import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Regression guard for go-to-k/cdkd#7929.
 *
 * A fixture's `cleanup()` runs `set +e` / `set +eu` so one failing teardown
 * call cannot abort the rest. The pre-run `cleanup` call at the top of
 * `verify.sh` then LEFT errexit and nounset off for every phase after it: a
 * failing AWS CLI call in an assertion no longer stopped the run, and an empty
 * result could read as success.
 *
 * Rule: a shell function in `tests/integration/**` that turns errexit (`e`) or
 * nounset (`u`) off in its OWN shell and is CALLED from the script body (a bare
 * `name` line, e.g. the pre-run `cleanup`) must turn it back on before its
 * closing brace. Two shapes are fine and are not flagged:
 *  - a `set +eu` inside a `( ... )` subshell, which dies with the subshell;
 *  - a function reached only through `trap ... EXIT INT TERM`: the script exits
 *    right after it, so nothing runs with the options off.
 */

const INTEG_ROOT = join(import.meta.dirname, '../../../tests/integration');

interface Violation {
  fn: string;
  line: number;
  options: string;
}

/** Functions that end with `e` and/or `u` still switched off in their own shell. */
function findLeakingFunctions(script: string): Violation[] {
  const lines = script.split('\n');
  const out: Violation[] = [];
  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^([A-Za-z_][A-Za-z0-9_]*)\(\)\s*\{\s*(#.*)?$/.test(lines[i])) continue;
    let e = i + 1;
    while (e < lines.length && !/^\}/.test(lines[e])) e++;
    ranges.push([i, e]);
    i = e;
  }
  for (let i = 0; i < lines.length; i++) {
    const head = /^([A-Za-z_][A-Za-z0-9_]*)\(\)\s*\{\s*(#.*)?$/.exec(lines[i]);
    if (!head) continue;
    let end = i + 1;
    while (end < lines.length && !/^\}/.test(lines[end])) end++;
    const off = new Map<string, number>(); // option letter -> line it was turned off
    let depth = 0; // nesting of `(` ... `)` subshell blocks, each on its own line
    for (let k = i + 1; k < end; k++) {
      const s = lines[k].trim();
      if (s === '' || s.startsWith('#')) continue;
      if (s === '(') depth++;
      else if (s === ')') depth = Math.max(0, depth - 1);
      // `( set +eu ...` opens a subshell on the same line; its options die with it.
      const oneLineSubshell = s.startsWith('(');
      const m = /^set ([+-])([a-z]+)(\s|$)/.exec(s);
      if (!m || oneLineSubshell || depth > 0) continue;
      for (const opt of ['e', 'u']) {
        if (!m[2].includes(opt)) continue;
        if (m[1] === '+') off.set(opt, k + 1);
        else off.delete(opt);
      }
    }
    // A bare call line (with or without arguments / `if` / `&&` / `||`) from the
    // script body. `trap` lines never match. A call whose next line restores the
    // options (`set -e...`) is safe.
    const callRe = new RegExp(`^\\s*(if !\\s*)?${head[1]}(\\s|;|$)`);
    // Only calls from the script body count: a call from inside another function
    // is as safe as that function is, and is judged when that function is.
    const called = lines.some((l, k) => {
      if (k >= i && k <= end) return false;
      if (ranges.some(([a, b]) => k >= a && k <= b) || !callRe.test(l)) return false;
      let n = k + 1;
      while (n < lines.length && (lines[n].trim() === '' || lines[n].trim().startsWith('#'))) n++;
      return !(n < lines.length && /^\s*set -[a-z]*e/.test(lines[n]));
    });
    if (off.size > 0 && called) {
      out.push({
        fn: head[1],
        line: Math.min(...off.values()),
        options: [...off.keys()].sort().join(''),
      });
    }
    i = end;
  }
  return out;
}

function listScripts(): string[] {
  const names: string[] = [];
  for (const e of readdirSync(INTEG_ROOT, { withFileTypes: true })) {
    if (e.isDirectory() && existsSync(join(INTEG_ROOT, e.name, 'verify.sh'))) {
      names.push(`${e.name}/verify.sh`);
    } else if (e.isFile() && e.name.endsWith('.sh')) {
      names.push(e.name);
    }
  }
  return names.sort();
}

describe('findLeakingFunctions', () => {
  it('flags a cleanup() that turns errexit off and never back on', () => {
    const v = findLeakingFunctions('cleanup() {\n  set +eu\n  rm -f x\n}\ncleanup\n');
    expect(v).toEqual([{ fn: 'cleanup', line: 2, options: 'eu' }]);
  });

  it('accepts a cleanup() that restores the options as its last line', () => {
    expect(findLeakingFunctions('cleanup() {\n  set +eu\n  rm -f x\n  set -euo pipefail\n}\ncleanup\n')).toEqual(
      [],
    );
  });

  it('flags a half restore (errexit back, nounset still off)', () => {
    const v = findLeakingFunctions('cleanup() {\n  set +eu\n  set -e\n}\ncleanup\n');
    expect(v).toEqual([{ fn: 'cleanup', line: 2, options: 'u' }]);
  });

  it('flags `set +e` alone', () => {
    expect(findLeakingFunctions('f() {\n  set +e\n  true\n}\nf\n')).toHaveLength(1);
  });

  it('ignores a function reached only through traps', () => {
    const trapOnly =
      "cleanup() {\n  set +eu\n  true\n}\ntrap cleanup EXIT\ntrap '(exit 130); cleanup; exit 130' INT\n";
    expect(findLeakingFunctions(trapOnly)).toEqual([]);
  });

  it('flags the same function once the script body calls it', () => {
    expect(findLeakingFunctions('cleanup() {\n  set +eu\n}\ncleanup || true\n')).toHaveLength(1);
  });

  it('sees a header with a trailing comment and a call with arguments', () => {
    const v = findLeakingFunctions('sweep() { # best effort\n  set +eu\n}\nsweep "$x" >/dev/null\n');
    expect(v).toHaveLength(1);
  });

  it('accepts a call whose next line restores the options', () => {
    expect(findLeakingFunctions('sweep() {\n  set +eu\n}\nsweep\nset -eu\n')).toEqual([]);
  });

  it('ignores `set +eu` inside a ( ... ) subshell', () => {
    expect(findLeakingFunctions('f() {\n  (\n    set +eu\n    true\n  )\n}\nf\n')).toEqual([]);
    expect(findLeakingFunctions('f() {\n  ( set +eu\n    true\n  )\n}\nf\n')).toEqual([]);
  });

  it('flags a toggle after a subshell closed', () => {
    const v = findLeakingFunctions('f() {\n  (\n    set +e\n  )\n  set +e\n}\nf\n');
    expect(v).toEqual([{ fn: 'f', line: 5, options: 'e' }]);
  });
});

describe('integration scripts restore errexit / nounset (#7929)', () => {
  const scripts = listScripts();

  it('finds the fixtures to scan', () => {
    expect(scripts.length).toBeGreaterThan(100);
  });

  it.each(scripts)('%s', (file) => {
    const found = findLeakingFunctions(readFileSync(join(INTEG_ROOT, file), 'utf8'))
      .map((v) => `${file}:${v.line} ${v.fn}() leaves \`${v.options}\` off`);
    expect(found).toEqual([]);
  });
});
