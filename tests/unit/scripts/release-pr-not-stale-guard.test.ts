import { readFileSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const CI_YML = join(REPO_ROOT, '.github', 'workflows', 'ci.yml');
const RELEASE_YML = join(REPO_ROOT, '.github', 'workflows', 'release.yml');

const JOB = 'release-pr-not-stale';
const STEP = 'release-please-owned files on main must be ancestors of this branch';
const CHANGELOG = 'CHANGELOG.md';
const MANIFEST = '.release-please-manifest.json';

interface CiWorkflow {
  jobs: Record<
    string,
    {
      if?: string;
      'continue-on-error'?: unknown;
      steps?: {
        name?: string;
        uses?: string;
        run?: string;
        if?: string;
        'continue-on-error'?: unknown;
        with?: Record<string, unknown>;
      }[];
    }
  >;
}

function workflow(): CiWorkflow {
  return parseYaml(readFileSync(CI_YML, 'utf8')) as CiWorkflow;
}

function jobSteps(): NonNullable<CiWorkflow['jobs'][string]['steps']> {
  const steps = workflow().jobs[JOB]?.steps;
  expect(steps, `job \`${JOB}\` is gone from .github/workflows/ci.yml`).toBeTruthy();
  return steps as NonNullable<CiWorkflow['jobs'][string]['steps']>;
}

function guardShell(): string {
  const step = jobSteps().find((s) => s.name === STEP);
  expect(
    step?.run,
    `the step \`${STEP}\` is gone from job \`${JOB}\` in .github/workflows/ci.yml. If it ` +
      `was renamed, update this extractor; if it was REMOVED, restore it — a release PR ` +
      `could then be merged stale with nothing objecting.`
  ).toBeTruthy();
  return step?.run as string;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.invalid',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.invalid',
    },
  }).trim();
}

function commit(repo: string, file: string, body: string, subject: string): string {
  writeFileSync(join(repo, file), body);
  git(repo, 'add', file);
  git(repo, 'commit', '-q', '-m', subject);
  return git(repo, 'rev-parse', 'HEAD');
}

function guardRun(cwd: string): { status: number; output: string } {
  try {
    const output = execFileSync('bash', ['-c', guardShell()], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
      stdio: 'pipe',
    });
    return { status: 0, output };
  } catch (error) {
    const e = error as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? 1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

describe('release-pr-not-stale', () => {
  let scratch: string | undefined;

  function scratchDir(): string {
    if (!scratch) throw new Error('scratch directory was never created');
    return scratch;
  }
  let cloneSeq = 0;

  interface Fixture {
    remote: string;
    tip: string;
    base: string;
  }

  function makeRemote(name: string, lastFile: string, seedManifest = true): Fixture {
    const origin = join(scratchDir(), `${name}-origin`);
    mkdirSync(origin);
    git(origin, 'init', '-q', '-b', 'main');
    writeFileSync(join(origin, CHANGELOG), '# Changelog\n\n## 0.1.0\n');
    if (seedManifest) writeFileSync(join(origin, MANIFEST), '{ ".": "0.1.0" }\n');
    git(origin, 'add', '.');
    git(origin, 'commit', '-q', '-m', 'chore(release): 0.1.0');
    const base = commit(origin, 'src.txt', 'work\n', 'feat: something');
    const tip =
      lastFile === CHANGELOG
        ? commit(origin, CHANGELOG, '# Changelog\n\n## 0.1.0 (normalized)\n', 'chore(docs): normalize')
        : commit(origin, MANIFEST, '{ ".": "0.1.0-edited" }\n', 'chore: hand-edit the manifest');

    const remote = join(scratchDir(), `${name}-remote.git`);
    execFileSync('git', ['clone', '-q', '--bare', origin, remote], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    });
    return { remote, tip, base };
  }

  function releaseBranchAt(fixture: Fixture, at: string): string {
    const wt = join(scratchDir(), `wt-${cloneSeq++}`);
    execFileSync('git', ['clone', '-q', fixture.remote, wt], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    });
    git(wt, 'checkout', '-q', '-b', 'release-please--branches--main', at);
    commit(wt, 'RELEASE_NOTE.txt', 'release-please commit\n', 'chore(release): 0.1.1');
    return wt;
  }

  let changelogFixture: Fixture;
  let manifestFixture: Fixture;
  let noManifestFixture: Fixture;

  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), 'cdkd-release-stale-'));
    changelogFixture = makeRemote('changelog', CHANGELOG);
    manifestFixture = makeRemote('manifest', MANIFEST);
    // No manifest ever on main; the CHANGELOG arm can pass here, so it cannot mask the verdict.
    noManifestFixture = makeRemote('nomanifest', CHANGELOG, false);
  });

  afterAll(() => {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  describe('the checkout the guard depends on', () => {
    it('takes the PR HEAD, not the default merge ref', () => {
      const checkout = jobSteps().find((s) => (s.uses ?? '').startsWith('actions/checkout@'));
      expect(checkout, `job \`${JOB}\` no longer checks anything out`).toBeTruthy();
      expect(checkout?.with?.['ref']).toBe('${{ github.event.pull_request.head.sha }}');
    });

    it('fetches the full history the ancestry test needs', () => {
      const checkout = jobSteps().find((s) => (s.uses ?? '').startsWith('actions/checkout@'));
      // Not Number(): it maps null or "" to 0, but actions/checkout clones those at depth 1.
      expect(String(checkout?.with?.['fetch-depth'] ?? '')).toBe('0');
    });

    it('lets the shell exit status decide the job', () => {
      const step = jobSteps().find((s) => s.name === STEP);
      expect(step?.['continue-on-error'] ?? false).toBe(false);
      expect(step?.if).toBeUndefined();
      expect(workflow().jobs[JOB]?.['continue-on-error'] ?? false).toBe(false);
    });
  });

  describe('each owned file separately', () => {
    it('passes on a release branch cut from current main', () => {
      const { status, output } = guardRun(releaseBranchAt(changelogFixture, 'origin/main'));
      expect(status).toBe(0);
      expect(output).not.toContain('::error::');
    });

    it('fails when main moved CHANGELOG.md after the branch was cut', () => {
      const { status, output } = guardRun(
        releaseBranchAt(changelogFixture, changelogFixture.base)
      );
      expect(status).not.toBe(0);
      expect(output).toContain(CHANGELOG);
      expect(output).toContain(changelogFixture.tip);
      expect(output).toContain('re-run release.yml');
      expect(output).not.toContain(`${MANIFEST} was last changed`);
    });

    it('fails when main moved the manifest after the branch was cut', () => {
      const { status, output } = guardRun(releaseBranchAt(manifestFixture, manifestFixture.base));
      expect(status).not.toBe(0);
      expect(output).toContain(MANIFEST);
      expect(output).toContain(manifestFixture.tip);
      expect(output).not.toContain(`${CHANGELOG} was last changed`);
    });

    it('fails closed when an owned file has no history on main', () => {
      const { status, output } = guardRun(releaseBranchAt(noManifestFixture, 'origin/main'));
      expect(status).not.toBe(0);
      expect(output).toContain('cannot evaluate staleness');
      expect(output).toContain(MANIFEST);
      expect(output).not.toContain(`${CHANGELOG} has no commit history`);
    });
  });

  describe('the job stays wired to the thing it guards', () => {
    it('checks exactly the files release-please owns', () => {
      const m = /^for f in (.+); do$/m.exec(guardShell());
      expect(m, "the guard's `for f in ...; do` loop is gone").not.toBeNull();
      expect((m as RegExpExecArray)[1]!.trim().split(/\s+/).sort()).toEqual(
        [CHANGELOG, MANIFEST].sort()
      );
    });

    it('is guarded by the branch prefix release-please actually produces', () => {
      expect(workflow().jobs[JOB]?.if).toBe("startsWith(github.head_ref, 'release-please--')");
      // A release-please major can change the branch prefix: a major pin bump must force a
      // re-check of `if:`.
      const pin = /googleapis\/release-please-action@[0-9a-f]{40} # v(\d+)/.exec(
        readFileSync(RELEASE_YML, 'utf8')
      );
      expect(pin, 'release.yml no longer SHA-pins googleapis/release-please-action').not.toBeNull();
      expect(
        (pin as RegExpExecArray)[1],
        'release-please was bumped to a new MAJOR. Its release branch prefix is a property ' +
          `of that major — re-verify that a release PR's head still starts with ` +
          "'release-please--' before updating this expectation."
      ).toBe('5');
    });
  });
});
