import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, it, expect } from 'vite-plus/test';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CI_YML = join(REPO_ROOT, '.github', 'workflows', 'ci.yml');

/** Only this step, minus `#` lines: a guard moved to another step or commented out must fail. */
function unitTestStep(): string {
  const yml = readFileSync(CI_YML, 'utf8');
  const start = yml.indexOf('- name: unit tests');
  expect(
    start,
    'the `- name: unit tests` step is gone from .github/workflows/ci.yml. If it was renamed, ' +
      'update this extractor; if the suite is no longer run there, this whole file is moot.'
  ).toBeGreaterThan(-1);
  const next = yml.indexOf('\n      - ', start);
  return yml
    .slice(start, next === -1 ? undefined : next)
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
}

// Extract the predicate from `ci.yml` rather than copying the grep, so the two cannot drift.
function guardPatternFromWorkflow(): string {
  const step = unitTestStep();
  const match = /grep -qE '([^']+)' \/tmp\/unit-test\.log/.exec(step);
  expect(
    match,
    'could not find the `Test Files` guard in .github/workflows/ci.yml. If the step was ' +
      'renamed or rewritten, update this extractor; if the guard was REMOVED, restore it — ' +
      'without it a task-runner failure that runs no tests reports a green CI.'
  ).not.toBeNull();
  return (match as RegExpExecArray)[1] as string;
}

function guardStatus(pattern: string, text: string): number {
  const dir = mkdtempSync(join(tmpdir(), 'cdkd-ci-guard-'));
  const log = join(dir, 'unit-test.log');
  writeFileSync(log, text);
  try {
    execFileSync('grep', ['-qE', pattern, log]);
    return 0;
  } catch (error) {
    return (error as { status?: number }).status ?? 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('the CI guard that asserts the unit suite actually ran', () => {
  const pattern = guardPatternFromWorkflow();

  it('passes on the summary a real run prints', () => {
    // The exact bytes vitest emits under a pty, leading space included.
    expect(guardStatus(pattern, ' Test Files  843 passed (843)\n')).toBe(0);
  });

  it('passes on the ANSI-COLOURED summary CI actually produces', () => {
    // Copied from a CI log: vitest colours the summary there, so the line starts with an escape
    // sequence, not a space.
    const e = '\u001b';
    const coloured = `${e}[2m Test Files ${e}[22m ${e}[1m${e}[32m845 passed${e}[39m${e}[22m${e}[90m (845)${e}[39m\n`;
    expect(guardStatus(pattern, coloured)).toBe(0);
  });

  it('passes on a coloured FAILING summary too', () => {
    const e = '\u001b';
    expect(
      guardStatus(pattern, `${e}[2m Test Files ${e}[22m ${e}[1m${e}[31m1 failed${e}[39m | 844 passed\n`)
    ).toBe(0);
  });

  it('FAILS on the silent no-op that motivated it', () => {
    const noop = [
      'VITE+ - The Unified Toolchain for the Web',
      '',
      '✗ Cache lookup failed: Encoded sequence length exceeded preallocation limit of 4194304 bytes (needed 6871312 bytes)',
      '---',
      'vp run: 0/0 cache hit (0%). (Run `vp run --last-details` for full details)',
      '',
    ].join('\n');
    expect(guardStatus(pattern, noop)).not.toBe(0);
  });

  it('FAILS on empty output', () => {
    expect(guardStatus(pattern, '')).not.toBe(0);
  });

  it('does not pass on the words appearing in prose rather than as a summary line', () => {
    expect(guardStatus(pattern, 'error: no Test Files summary was printed\n')).not.toBe(0);
  });

  it('the workflow still pipes through tee and sets pipefail', () => {
    const step = unitTestStep();
    expect(step).toContain('set -o pipefail');
    expect(step).toContain('tee /tmp/unit-test.log');
  });
});
