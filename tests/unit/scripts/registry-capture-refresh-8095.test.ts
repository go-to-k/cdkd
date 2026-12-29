/**
 * go-to-k/cdkd#8095: every capture the CFn schema refresh writes is refreshed,
 * counted as drift, committed, and probed by
 * `.github/workflows/cfn-schema-refresh.yml`.
 *
 * `scripts/refresh-registry-captures.ts` lists the captures, built from the
 * refresh scripts' own path constants. This file holds:
 * - the committed `tests/fixtures/cfn-registry-*.json` files EQUAL to that list
 *   (a capture added by hand, as #8086's was, fails until it has a refresh);
 * - every `scripts/refresh-registry-*.ts` writer in the list;
 * - each task registered, running its script, and run by its workflow step;
 * - each workflow path list EQUAL to the list (#8082 / #8099 added five
 *   captures the job rewrote and never committed);
 * - each capture's `remeasure` equal to the measure scripts that read it, and
 *   each named in the runbook.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';
import { REFRESH_CAPTURES } from '../../../scripts/refresh-registry-captures.ts';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');

const workflowSteps = (
  parseYaml(read('.github/workflows/cfn-schema-refresh.yml')) as {
    jobs: { refresh: { steps: Array<{ name?: string; run?: string }> } };
  }
).jobs.refresh.steps;
/** A step's shell with `#` comment lines removed, continuations joined. */
const shellOf = (name: string): string => {
  const step = workflowSteps.find((s) => s.name === name);
  expect(step?.run, `no step named ${JSON.stringify(name)}`).toBeDefined();
  return step!
    .run!.split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n')
    .replace(/\\\n\s*/g, ' ');
};
/** The capture paths (`tests/fixtures/*.json`) on the first line matching `anchor`. */
const capturesOn = (shell: string, anchor: RegExp): string[] => {
  const line = shell.split('\n').find((l) => anchor.test(l));
  expect(line, `no line matches ${anchor}`).toBeDefined();
  return [...line!.matchAll(/tests\/fixtures\/[^\s)'"]+\.json/g)].map((m) => m[0]).sort();
};

const capturePaths = REFRESH_CAPTURES.map((c) => c.path).sort();

describe('the refresh capture list (go-to-k/cdkd#8095)', () => {
  it('names each committed registry capture, and nothing absent', () => {
    // A literal floor: the list cannot shrink to nothing with the fence green.
    expect(REFRESH_CAPTURES.length).toBeGreaterThanOrEqual(13);
    expect(new Set(capturePaths).size, 'a path is listed twice').toBe(capturePaths.length);
    const onDisk = readdirSync(join(REPO_ROOT, 'tests/fixtures'))
      .filter((f) => /^cfn-registry-.*\.json$/.test(f))
      .map((f) => `tests/fixtures/${f}`)
      .sort();
    expect(onDisk.length).toBeGreaterThanOrEqual(12);
    expect(
      capturePaths.filter((p) => p.startsWith('tests/fixtures/cfn-registry-')),
      'a committed registry capture has no refresh, or a listed one is not committed'
    ).toEqual(onDisk);
    for (const path of capturePaths) expect(existsSync(join(REPO_ROOT, path)), path).toBe(true);
  });

  it('lists every capture path a listed script spells, so a new output is listed before it is first written', () => {
    // An output a script gains is in its source before it is on disk, so the
    // on-disk equality above cannot see it until someone commits a first capture.
    for (const script of new Set(REFRESH_CAPTURES.map((c) => c.script))) {
      const spelled = [...read(script).matchAll(/'(tests\/fixtures\/[^']+\.json)'/g)].map((m) => m[1]!);
      expect(spelled.length, `${script} spells no capture path`).toBeGreaterThan(0);
      for (const path of spelled) expect(capturePaths, `${script} spells ${path}`).toContain(path);
    }
  });

  it('lists every registry refresh script as a writer', () => {
    const writers = readdirSync(join(REPO_ROOT, 'scripts'))
      .filter((f) => /^refresh-registry-.*\.(?:ts|mjs)$/.test(f) && f !== 'refresh-registry-captures.ts')
      .map((f) => `scripts/${f}`)
      .sort();
    expect(writers.length).toBeGreaterThanOrEqual(5);
    expect([...new Set(REFRESH_CAPTURES.map((c) => c.script))].filter((s) => s.startsWith('scripts/refresh-registry-')).sort()).toEqual(writers);
  });

  it('registers each task, running its script, and runs it in its workflow step', () => {
    const vite = read('vite.config.ts');
    for (const { task, script, step } of REFRESH_CAPTURES) {
      const def = vite.match(new RegExp(`'${task}': \\{\\s*command:\\s*'([^']*)'`));
      expect(def, `${task} is not a vite.config.ts task`).not.toBeNull();
      expect(def![1], task).toBe(`node --experimental-strip-types ${script}`);
      expect(shellOf(step), `${step} does not run ${task}`).toMatch(
        new RegExp(`^\\s*vp run ${task} 2>&1 \\| tee -a /tmp/refresh\\.log$`, 'm')
      );
    }
  });

  it('counts, reports, commits and probes exactly the listed captures', () => {
    const drift = shellOf('Detect drift');
    expect(capturesOn(drift, /changes=\$\(git status --porcelain -- /), 'Detect drift (status)').toEqual(capturePaths);
    expect(capturesOn(drift, /git --no-pager diff --stat -- /), 'Detect drift (diff --stat)').toEqual(capturePaths);
    expect(capturesOn(shellOf('Publish the refresh'), /^\s*git add /), 'Publish (git add)').toEqual(capturePaths);
    expect(
      capturesOn(shellOf('Mark whether the PR needs a decision'), /regen=\$\(git status --porcelain -- /),
      'Mark (regen probe)'
    ).toEqual(capturePaths);
  });

  it('runs every population suite in registry-population-tests, derived from what reads a measurement', () => {
    // The family: suites outside tests/unit/scripts that read a measure
    // script's output, the optional-name capture they decide row by row, or
    // the spec gap the captures are held to (go-to-k/cdkd#8241).
    const measured = readdirSync(join(REPO_ROOT, 'scripts'))
      .filter((f) => /^measure-.*\.ts$/.test(f))
      .flatMap((f) => [...read(`scripts/${f}`).matchAll(/cfn-[a-z-]+-measured\.json/g)].map((m) => m[0]));
    const needles = [...new Set([...measured, 'cfn-registry-optional-names.json', 'scripts/registry-spec-gap.ts'])];
    expect(needles.length).toBeGreaterThanOrEqual(5);
    const walk = (dir: string): string[] =>
      readdirSync(join(REPO_ROOT, dir), { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(`${dir}/${e.name}`) : e.name.endsWith('.test.ts') ? [`${dir}/${e.name}`] : []
      );
    const family = walk('tests/unit')
      .filter((f) => !f.startsWith('tests/unit/scripts/'))
      .filter((f) => needles.some((n) => read(f).includes(n)))
      .sort();
    expect(family.length).toBeGreaterThanOrEqual(3);
    const line = shellOf('Regenerate the derived artifacts').match(
      /run_check registry-population-tests\s+vp test run ([^\n]*)/
    );
    expect(line, 'the registry-population-tests run_check is gone').not.toBeNull();
    const filters = line![1]!.trim().split(/\s+/);
    for (const file of family) {
      expect(filters.filter((n) => file.includes(n)), `${file}: no filter, or more than one`).toHaveLength(1);
    }
    for (const needle of filters) {
      expect(family.filter((f) => f.includes(needle)), `filter ${needle} selects no family suite`).not.toEqual([]);
    }
  }, CONTENDED_CASE_TIMEOUT_MS);

  it('names, per capture, every measure script that reads it, and the runbook names each', () => {
    const measures = readdirSync(join(REPO_ROOT, 'scripts')).filter((f) => /^measure-.*\.ts$/.test(f));
    expect(measures.length).toBeGreaterThanOrEqual(3);
    const runbook = read('docs/schema-refresh-runbook.md');
    for (const { path, remeasure, alsoReadBy = [] } of REFRESH_CAPTURES) {
      const base = path.split('/').pop()!;
      const readers = measures.filter((f) => read(`scripts/${f}`).includes(base)).map((f) => `scripts/${f}`);
      expect([...remeasure, ...alsoReadBy].sort(), `${path}: measure scripts reading it`).toEqual(readers.sort());
      expect(remeasure.filter((s) => alsoReadBy.includes(s)), `${path}: listed both ways`).toEqual([]);
      for (const script of remeasure) {
        expect(runbook, `the runbook does not name ${script}`).toContain(`\`${script}\``);
      }
      if (remeasure.length > 0) expect(runbook, `the runbook does not name ${base}`).toContain(`\`${base}\``);
    }
  });
});
