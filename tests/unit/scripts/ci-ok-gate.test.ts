import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { describe, expect, it } from 'vite-plus/test';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const CI_YML = join(REPO_ROOT, '.github', 'workflows', 'ci.yml');
const DOCS_DEPLOY_YML = join(REPO_ROOT, '.github', 'workflows', 'docs-deploy.yml');

const GATE_STEP = 'every upstream job succeeded or was skipped';

interface CiWorkflow {
  on?: Record<
    string,
    { paths?: unknown; 'paths-ignore'?: unknown; branches?: unknown; types?: unknown } | null
  >;
  jobs: Record<
    string,
    {
      if?: string;
      needs?: string[];
      env?: Record<string, string>;
      permissions?: unknown;
      'continue-on-error'?: unknown;
      steps?: { name?: string; run?: string; if?: string; 'continue-on-error'?: unknown }[];
    }
  >;
}

function workflow(): CiWorkflow {
  return parseYaml(readFileSync(CI_YML, 'utf8')) as CiWorkflow;
}

function gateShell(): string {
  const step = workflow().jobs['ci-ok']?.steps?.find((s) => s.name === GATE_STEP);
  expect(
    step?.run,
    `ci-ok has no \`${GATE_STEP}\` step with a \`run:\` body in .github/workflows/ci.yml. ` +
      'If the step was renamed, update this extractor; if it was REMOVED, restore it — ' +
      'without it the sole required status check asserts nothing.'
  ).toBeTruthy();
  return step?.run as string;
}

function gateStatus(results: string, expectedUpstream: string): number {
  try {
    execFileSync('bash', ['-c', gateShell()], {
      env: {
        ...process.env,
        RESULTS: results,
        EXPECTED_UPSTREAM: expectedUpstream,
      },
      stdio: 'pipe',
    });
    return 0;
  } catch (error) {
    return (error as { status?: number }).status ?? 1;
  }
}

describe('ci-ok — the single required status check', () => {
  it('gates every other job in the workflow', () => {
    const jobs = workflow().jobs;
    const names = Object.keys(jobs);

    expect(
      names.length,
      'ci.yml has fewer jobs than when this fence was written — re-read it before ' +
        'lowering this floor.'
    ).toBeGreaterThanOrEqual(5);

    const gated = new Set(jobs['ci-ok']?.needs ?? []);
    const ungated = names.filter((n) => n !== 'ci-ok' && !gated.has(n));
    expect(
      ungated,
      `these ci.yml jobs are not in ci-ok's \`needs:\`, so they are outside the merge ` +
        `gate and can be red while the required check is green: ${ungated.join(', ')}. ` +
        `Add them to \`needs:\` and bump EXPECTED_UPSTREAM.`
    ).toEqual([]);

    const phantom = [...gated].filter((n) => !names.includes(n));
    expect(phantom, `ci-ok \`needs:\` names jobs that do not exist: ${phantom.join(', ')}`).toEqual(
      []
    );
  });

  it('runs even when an upstream job failed', () => {
    expect(workflow().jobs['ci-ok']?.if).toBe('always()');
  });

  it('declares the upstream count its shell checks against', () => {
    const job = workflow().jobs['ci-ok'];
    expect(job?.env?.['EXPECTED_UPSTREAM']).toBe(String(job?.needs?.length ?? -1));
  });

  it('lets the shell exit status decide the job', () => {
    // `?? false`: an explicit `continue-on-error: false` is also correct.
    const job = workflow().jobs['ci-ok'];
    const step = job?.steps?.find((s) => s.name === GATE_STEP);
    expect(step?.['continue-on-error'] ?? false).toBe(false);
    expect(step?.if).toBeUndefined();
    expect(job?.['continue-on-error'] ?? false).toBe(false);
  });

  it('keeps every gated job unconditional and failing', () => {
    const jobs = workflow().jobs;
    const ALLOWED_CONDITIONAL = new Set(['ci-ok', 'release-pr-not-stale']);
    const offenders: string[] = [];
    for (const [name, j] of Object.entries(jobs)) {
      if (j.if !== undefined && !ALLOWED_CONDITIONAL.has(name)) {
        offenders.push(`${name} (job if:)`);
      }
      if ((j['continue-on-error'] ?? false) !== false) {
        offenders.push(`${name} (job continue-on-error)`);
      }
      for (const s of j.steps ?? []) {
        const label = s.name ?? s.run?.split('\n')[0] ?? '<step>';
        if (s.if !== undefined && !ALLOWED_CONDITIONAL.has(name)) {
          offenders.push(`${name} > ${label} (step if:)`);
        }
        // Applies to ALLOWED_CONDITIONAL jobs too: step-level `continue-on-error` turns a failed
        // step into job success.
        if ((s['continue-on-error'] ?? false) !== false) {
          offenders.push(`${name} > ${label} (step continue-on-error)`);
        }
      }
    }
    expect(
      offenders,
      `these ci.yml jobs can report a verdict ci-ok counts without earning it: ` +
        `${offenders.join(', ')}. ci-ok accepts a SKIPPED upstream and cannot tell a ` +
        `continue-on-error success from a real one, so any of these makes the gate green ` +
        `over a CI that ran nothing. If the condition is intended, teach ci-ok to tell ` +
        `"skipped because not applicable" from "skipped because nothing ran".`
    ).toEqual([]);
  });

  it('pins the least privilege each new job was given', () => {
    expect(workflow().jobs['ci-ok']?.permissions).toEqual({});
    expect(workflow().jobs['release-pr-not-stale']?.permissions).toEqual({ contents: 'read' });
  });

  it('runs on every PR, so ci-ok can be a required check at all', () => {
    const pr = workflow().on?.['pull_request'];
    expect(pr, 'ci.yml no longer triggers on `pull_request`').not.toBeUndefined();
    expect(pr?.paths).toBeUndefined();
    expect(pr?.['paths-ignore']).toBeUndefined();
    expect(pr?.types).toBeUndefined();
    expect(pr?.branches).toEqual(['main']);
  });

  it('takes the results through env, not as inlined expression text', () => {
    expect(gateShell()).not.toContain('${{');
    expect(workflow().jobs['ci-ok']?.env?.['RESULTS']).toContain('join(needs.*.result');
  });

  describe('the extracted step', () => {
    it('passes when every upstream job succeeded', () => {
      expect(gateStatus('success success success success', '4')).toBe(0);
    });

    it('passes when an upstream job was skipped', () => {
      expect(gateStatus('success skipped success skipped', '4')).toBe(0);
    });

    it('fails on a failed upstream job', () => {
      expect(gateStatus('success failure success success', '4')).not.toBe(0);
    });

    it('fails on a cancelled upstream job', () => {
      expect(gateStatus('success cancelled success success', '4')).not.toBe(0);
    });

    it('fails when the results render empty', () => {
      expect(gateStatus('', '4')).not.toBe(0);
    });

    it('fails when fewer results arrive than the needs list declares', () => {
      expect(gateStatus('success success', '4')).not.toBe(0);
    });
  });
});

describe('the other required checks this workflow cannot reach', () => {
  it('docs-deploy runs on every PR so its `build` can be a required check', () => {
    const docs = parseYaml(readFileSync(DOCS_DEPLOY_YML, 'utf8')) as {
      on?: Record<string, unknown>;
      jobs?: Record<string, unknown>;
    };
    expect(docs.jobs?.['build'], 'docs-deploy.yml no longer has a `build` job to require').toBeTruthy();
    expect(
      docs.on,
      'docs-deploy.yml no longer triggers on `pull_request`, so its required `build` check ' +
        'never reports and every PR blocks at "Expected".'
    ).toHaveProperty('pull_request');
    const pr = docs.on?.['pull_request'] as { paths?: unknown } | null | undefined;
    expect(
      pr == null || pr.paths === undefined,
      'docs-deploy.yml regained a `paths:` filter on `pull_request`. The workflow then does ' +
        'not start on a PR that matches nothing, the required `build` check never reports, ' +
        'and every such PR is blocked forever. Remove the filter, or drop `build` from the ' +
        "ruleset's required checks."
    ).toBe(true);
  });

  it('cancels superseded docs builds on PRs but never on main', () => {
    const docs = parseYaml(readFileSync(DOCS_DEPLOY_YML, 'utf8')) as {
      concurrency?: { 'cancel-in-progress'?: unknown };
    };
    expect(docs.concurrency?.['cancel-in-progress']).toBe(
      "${{ github.event_name == 'pull_request' }}"
    );
  });
});
