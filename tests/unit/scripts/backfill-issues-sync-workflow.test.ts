import { describe, it, expect } from 'vite-plus/test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { parse as parseYaml } from 'yaml';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const WORKFLOW_PATH = join(REPO_ROOT, '.github', 'workflows', 'backfill-issues-sync.yml');

const workflow = readFileSync(WORKFLOW_PATH, 'utf8');
/**
 * Both views are needed: text for the literal shell, parsed YAML for triggers, permissions and
 * step wiring.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const parsed: any = parseYaml(workflow);

const steps: Array<{
  name?: string;
  if?: string;
  run?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}> = parsed.jobs.sync.steps;

const byName = (name: string) => {
  const step = steps.find((s) => s.name === name);
  expect(step, `no step named ${JSON.stringify(name)} — it was renamed or deleted`).toBeDefined();
  return step!;
};

/** Strip `#` lines: the workflow's comments quote the wrong forms, which would skew the assertions. */
const shellOf = (name: string) =>
  byName(name)
    .run!.split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');

const RENDER_STEP = "Render the reconciliation plan from main's coverage map";
const RECONCILE_STEP = 'Reconcile the per-type issues';

const COVERAGE_MAP = 'src/provisioning/property-coverage.generated.ts';

/**
 * Refusals are early `exit 0` guards, so assert the arm exits; the write legitimately appears
 * after it.
 */
const guardArm = (shell: string, needle: string) => {
  const at = shell.indexOf(needle);
  expect(at, `the guard announcing ${JSON.stringify(needle)} is gone`).toBeGreaterThan(-1);
  const rest = shell.slice(at);
  const end = rest.search(/\n\s*fi\b/);
  expect(end, `the guard announcing ${JSON.stringify(needle)} is never closed`).toBeGreaterThan(-1);
  return rest.slice(0, end);
};

describe('backfill-issues-sync workflow (issue #2774)', () => {
  it('is not vacuous — the file exists and has real content', () => {
    expect(workflow.length).toBeGreaterThan(2000);
  });

  describe('triggering', () => {
    it('fires on main pushes that move the coverage map, and on nothing else', () => {
      expect(parsed.on.push.branches).toEqual(['main']);
      expect(parsed.on.push.paths).toEqual([COVERAGE_MAP]);
      expect(
        readFileSync(join(REPO_ROOT, 'scripts/diagnose-schema-refresh.mjs'), 'utf8'),
        `the renderer no longer reads ${COVERAGE_MAP} — the path filter is now wrong`
      ).toContain(COVERAGE_MAP);
    });

    it('is manually dispatchable — the documented recovery path', () => {
      expect(parsed.on).toHaveProperty('workflow_dispatch');
      expect(workflow).toMatch(/^\s*workflow_dispatch:$/m);
    });
  });

  describe('blast radius', () => {
    it('denies permissions at the top level and grants the job exactly two', () => {
      expect(parsed.permissions).toEqual({});
      expect(workflow).toMatch(/^permissions: \{\}$/m);
      expect(parsed.jobs.sync.permissions).toEqual({
        contents: 'read',
        issues: 'write',
      });
    });

    it('checks out WITHOUT persisting the token into .git/config', () => {
      const checkout = steps.find((s) => s.uses?.startsWith('actions/checkout@'));
      expect(checkout, 'no checkout step found').toBeDefined();
      expect(checkout!.with?.['persist-credentials']).toBe(false);
      expect(checkout!.with?.['ref']).toBe('main');
    });

    it('pins every action to a full commit SHA', () => {
      // A version comment follows each pinned SHA, so the pattern must not anchor at end of line.
      const uses = [...workflow.matchAll(/^\s*(?:- )?uses:\s+(\S+)/gm)].map((m) => m[1]!);
      expect(
        uses.length,
        'no `uses:` lines found — the parser stopped seeing the file'
      ).toBeGreaterThanOrEqual(2);
      for (const ref of uses) {
        expect(ref, `${ref} is not pinned to a 40-character commit SHA`).toMatch(/@[0-9a-f]{40}$/);
      }
    });

    it('keeps the RENDER out of the token-holding step', () => {
      const render = byName(RENDER_STEP);
      const reconcile = byName(RECONCILE_STEP);
      expect(render.env, 'the render step must hold no token').toBeUndefined();
      expect(reconcile.env?.['GH_TOKEN']).toBe('${{ secrets.GITHUB_TOKEN }}');
      const order = steps.map((s) => s.name);
      expect(order.indexOf(RENDER_STEP)).toBeGreaterThan(-1);
      expect(order.indexOf(RENDER_STEP)).toBeLessThan(order.indexOf(RECONCILE_STEP));
      expect(shellOf(RECONCILE_STEP), 'the RENDER is back in the token-holding step').not.toContain(
        'diagnose-schema-refresh.mjs'
      );
      expect(shellOf(RENDER_STEP), 'the render step now calls gh').not.toMatch(/(^|\s)gh\s/);
    });
  });

  describe('rendering', () => {
    it('REGENERATES the umbrella checklist from the coverage map', () => {
      const render = shellOf(RENDER_STEP);
      expect(render).toContain('node scripts/diagnose-schema-refresh.mjs --backfill-issues');
      expect(render).toContain('/tmp/plan.json');
      const step = shellOf(RECONCILE_STEP);
      expect(step).toContain('node scripts/sync-backfill-issues.ts /tmp/plan.json');
      for (const verb of ['gh issue edit', 'gh issue comment', 'INDEX_OUT', '/tmp/index.md']) {
        expect(step, `an issue-body write is back via '${verb}'`).not.toContain(verb);
      }
    });

    it('refuses a render that is not a plan, rather than reconciling against one', () => {
      const render = shellOf(RENDER_STEP);
      expect(render, 'the render guard accepts a file that is merely non-empty').not.toMatch(
        /\[ -s \/tmp\/plan\.json \]/
      );
      // Check the type of `.types`, never its length: a finished campaign legally renders an empty
      // array.
      expect(render, 'the shape guard is gone').toMatch(
        /jq -e '\.types \| type == "array"' \/tmp\/plan\.json/
      );
      expect(render, 'a length test makes a finished campaign unrepresentable').not.toMatch(
        /\.types \| length/
      );
      expect(render).toContain('set -euo pipefail');
      expect(render.indexOf('> /tmp/plan.json')).toBeLessThan(
        render.indexOf('jq -e \'.types | type == "array"\'')
      );
    });

    it('is backed by the script exiting non-zero, not by the guard alone', () => {
      const script = readFileSync(join(REPO_ROOT, 'scripts/diagnose-schema-refresh.mjs'), 'utf8');
      expect(script).toContain('RENDER_ONLY_FLAGS.has(flag)');
      expect(script).toContain('process.exitCode = 1');
      expect(script).toMatch(
        /RENDER_ONLY_FLAGS = new Set\(\[[^\]]*'--backfill-issues'[^\]]*\]\)/
      );
    });
  });

  describe('the reconcile step', () => {
    it('RUNS the step: the reconciler runs and no issue body is written from shell', () => {
      // The stub `gh` must fail closed on unmodelled calls, so a reintroduced body write fails the
      // step.
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-sync-run-'));
      try {
        const bin = join(dir, 'bin');
        mkdirSync(bin, { recursive: true });
        const log = join(dir, 'gh.log');
        writeFileSync(
          join(bin, 'gh'),
          `#!/bin/bash
echo "gh $*" >> "$GH_LOG"
case "$1 $2" in
  "label create") ;;
  *) echo "stub gh: unmodelled subcommand: $*" >&2; exit 1 ;;
esac
`,
          { mode: 0o755 }
        );
        writeFileSync(
          join(bin, 'node'),
          `#!/bin/bash
echo "node $*" >> "$GH_LOG"
`,
          { mode: 0o755 }
        );
        writeFileSync(join(dir, 'step.sh'), shellOf(RECONCILE_STEP));
        const res = spawnSync('bash', [join(dir, 'step.sh')], {
          encoding: 'utf8',
          env: {
            PATH: `${bin}:${process.env['PATH'] ?? ''}`,
            HOME: dir,
            TMPDIR: dir,
            GH_LOG: log,
            SUBISSUE_LABEL: byName(RECONCILE_STEP).env!['SUBISSUE_LABEL']!,
          },
        });
        expect(res.status, `the step exited ${res.status}: ${res.stdout}${res.stderr}`).toBe(0);
        const calls = readFileSync(log, 'utf8');
        expect(calls, 'the step looks an issue up from shell again').not.toContain('gh issue list');
        expect(calls, 'the per-type label is not ensured before a create').toContain(
          `gh label create ${byName(RECONCILE_STEP).env!['SUBISSUE_LABEL']!}`
        );
        expect(calls, 'the reconciler was never invoked').toContain(
          'node scripts/sync-backfill-issues.ts /tmp/plan.json'
        );
        for (const verb of ['issue edit', 'issue view', 'issue comment']) {
          expect(calls, `the step reached '${verb}' — issue bodies are the reconciler's to write`)
            .not.toContain(verb);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);
  });

  describe('failure reporting', () => {
    it('lets the RECONCILER fail the run — it is the only write left', () => {
      const step = shellOf(RECONCILE_STEP);
      const at = step.lastIndexOf('node scripts/sync-backfill-issues.ts');
      expect(at, 'there is no reconciler invocation left to guard').toBeGreaterThan(-1);
      expect(
        step.slice(at),
        'the reconciler invocation swallows its own failure — every refusal would report green'
      ).not.toMatch(/\|\||\btrue\b/);
      expect(step, 'the reconciler is wrapped in an if that swallows its status').not.toMatch(
        /if !\s*(\S+=\S+\s+)*node scripts\/sync-backfill-issues\.ts/
      );
      expect(
        byName(RECONCILE_STEP),
        'the step continues on error — its refusals report green'
      ).not.toHaveProperty('continue-on-error');
      expect(parsed.jobs.sync, 'the JOB continues on error').not.toHaveProperty('continue-on-error');
    });

    it('ensures the per-type label BEFORE the reconciler can attach it', () => {
      const step = shellOf(RECONCILE_STEP);
      const labelAt = step.indexOf('gh label create');
      const nodeAt = step.indexOf('node scripts/sync-backfill-issues.ts');
      expect(labelAt, 'the label is never ensured').toBeGreaterThan(-1);
      expect(nodeAt).toBeGreaterThan(-1);
      expect(labelAt, 'the reconciler runs before the label it needs exists').toBeLessThan(nodeAt);
    });

    it('gives every step that runs a pipeline a pipefail before it', () => {
      for (const step of steps) {
        if (!step.name || !step.run) continue;
        const shell = shellOf(step.name);
        const pipeAt = shell.search(/\S \| \S|\|\s*\n/);
        if (pipeAt === -1) continue;
        const at = shell.indexOf('pipefail');
        expect(at, `${step.name}: runs a pipeline with no pipefail`).toBeGreaterThan(-1);
        expect(at, `${step.name}: pipefail is set after its first pipeline`).toBeLessThan(pipeAt);
      }
    });

  });
});
