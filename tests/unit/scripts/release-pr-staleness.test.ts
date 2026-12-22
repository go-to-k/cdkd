import {
  readFileSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  chmodSync,
  existsSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const WORKFLOW = join(repoRoot, '.github', 'workflows', 'release-pr-staleness.yml');

const CHANGELOG = 'CHANGELOG.md';
const MANIFEST = '.release-please-manifest.json';
const RELEASE_BRANCH = 'release-please--branches--main';

const DISARM_STEP = 'disarm auto-merge on a release PR main has moved past';

interface StalenessWorkflow {
  on?: Record<string, { types?: unknown; branches?: unknown } | null>;
  jobs?: Record<
    string,
    {
      permissions?: unknown;
      steps?: { name?: string; uses?: string; run?: string; with?: Record<string, unknown> }[];
    }
  >;
}

function workflow(): StalenessWorkflow {
  return parseYaml(readFileSync(WORKFLOW, 'utf8')) as StalenessWorkflow;
}

function disarmShell(): string {
  const step = workflow().jobs?.['disarm']?.steps?.find((s) => s.name === DISARM_STEP);
  expect(
    step?.run,
    `the \`${DISARM_STEP}\` step is gone from .github/workflows/release-pr-staleness.yml. ` +
      'If it was renamed, update this extractor; if it was REMOVED, restore it — a stale ' +
      'release PR could then auto-merge with nothing objecting.'
  ).toBeTruthy();
  return step?.run as string;
}

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...GIT_ENV },
    timeout: CONTENDED_CASE_TIMEOUT_MS,
  }).trim();
}

function commit(repo: string, file: string, body: string, subject: string): string {
  writeFileSync(join(repo, file), body);
  git(repo, 'add', file);
  git(repo, 'commit', '-q', '-m', subject);
  return git(repo, 'rev-parse', 'HEAD');
}

interface Run {
  status: number;
  output: string;
  /**
   * Not one line per call (a multi-line --body adds newlines): safe for `.some(includes)`, unsafe
   * to count.
   */
  ghCalls: string[];
}

describe('release-pr-staleness', { timeout: CONTENDED_CASE_TIMEOUT_MS }, () => {
  let scratch: string;
  let seq = 0;

  afterAll(() => {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  beforeAll(() => {
    try {
      execFileSync('jq', ['--version'], { stdio: 'ignore' });
    } catch {
      throw new Error(
        'this suite needs `jq` on PATH: the gh stub runs the workflow\'s own --jq filter through it'
      );
    }
    scratch = mkdtempSync(join(tmpdir(), 'cdkd-staleness-'));
  });

  function fixture(opts: {
    stale: boolean;
    armed: boolean;
    lastFile?: string;
    seedManifest?: boolean;
    noReleasePr?: boolean;
    disarmFails?: boolean;
    headRefMissing?: boolean;
    openPrs?: { number: number; headRef: string; fork: boolean }[];
    armedAnswer?: string;
    headRefAnswerEmpty?: boolean;
  }): { cwd: string; ghLog: string; tip: string; binDir: string } {
    const id = `f${seq++}`;
    const origin = join(scratch, `${id}-origin`);
    mkdirSync(origin);
    git(origin, 'init', '-q', '-b', 'main');
    writeFileSync(join(origin, CHANGELOG), '# Changelog\n\n## 0.1.0\n');
    if (opts.seedManifest !== false) {
      writeFileSync(join(origin, MANIFEST), '{ ".": "0.1.0" }\n');
    }
    git(origin, 'add', '.');
    git(origin, 'commit', '-q', '-m', 'chore(release): 0.1.0');
    const base = commit(origin, 'src.txt', 'work\n', 'feat: something');

    // The release commit touches an unowned file, so the branch is never an ancestor of main; only
    // owned-file tips decide.
    const lastFile = opts.lastFile ?? CHANGELOG;
    const tip =
      lastFile === CHANGELOG
        ? commit(origin, CHANGELOG, '# Changelog\n\n## 0.1.0 (normalized)\n', 'chore(docs): normalize')
        : commit(origin, MANIFEST, '{ ".": "0.1.0-edited" }\n', 'chore: hand-edit the manifest');

    git(origin, 'checkout', '-q', '-b', RELEASE_BRANCH, opts.stale ? base : tip);
    commit(origin, 'RELEASE_NOTE.txt', 'release-please\n', 'chore(release): 0.1.1');
    git(origin, 'checkout', '-q', 'main');

    const bare = join(scratch, `${id}-remote.git`);
    execFileSync('git', ['clone', '-q', '--bare', origin, bare], {
      env: { ...process.env, ...GIT_ENV },
      timeout: CONTENDED_CASE_TIMEOUT_MS,
    });
    const cwd = join(scratch, `${id}-work`);
    execFileSync('git', ['clone', '-q', bare, cwd], {
      env: { ...process.env, ...GIT_ENV },
      timeout: CONTENDED_CASE_TIMEOUT_MS,
    });

    // Delete from the bare remote too: removing only the clone's ref would let the fetch succeed.
    if (opts.headRefMissing) {
      git(bare, 'branch', '-D', RELEASE_BRANCH);
      git(cwd, 'update-ref', '-d', `refs/remotes/origin/${RELEASE_BRANCH}`);
    }

    const binDir = join(scratch, `${id}-bin`);
    mkdirSync(binDir);
    const ghLog = join(scratch, `${id}-gh.log`);
    // The stub runs the workflow's own `--jq` through real jq: a canned answer would pass even
    // with the filter deleted.
    const openPrs =
      opts.openPrs ??
      (opts.noReleasePr
        ? [{ number: 9, headRef: 'feat/unrelated', fork: false }]
        : [{ number: 42, headRef: RELEASE_BRANCH, fork: false }]);
    const restPrs = openPrs.map((o) => ({
      number: o.number,
      head: { ref: o.headRef, repo: o.fork ? { full_name: 'attacker/cdkd' } : { full_name: 'go-to-k/cdkd' } },
      base: { repo: { full_name: 'go-to-k/cdkd' } },
    }));
    // Unused unless the workflow reverts to `gh pr list`; its 30-item cut is what makes the
    // 40-fork case fail then. Keep both together.
    const ghListPrs = openPrs
      .slice(0, 30)
      .map((o) => ({ number: o.number, headRefName: o.headRef, isCrossRepository: o.fork }));
    const ghStub = `#!/usr/bin/env bash
echo "$*" >> "$GH_LOG"
# Pull the --jq expression, and the PR number, out of argv the way real gh
# consumes them.
filter=""
prnum=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--jq" ]; then filter="$a"; fi
  case "$prev" in view | merge | comment) prnum="$a" ;; esac
  prev="$a"
done
case "$*" in
  *"api repos/"*pulls*) jq -r "$filter" "$(dirname "$0")/rest.json" ;;
  *"pr list"*)          jq -r "$filter" "$(dirname "$0")/ghlist.json" ;;
  *autoMergeRequest*) cat "$(dirname "$0")/armed.txt" ;;
  # The head ref of the PR the shell ACTUALLY matched, read back out of the
  # same canned list — not a constant. A constant meant no case could drive an
  # attacker-shaped branch name into \`git fetch\`, the one place a head ref
  # reaches a shell, so the earlier hardening protected the STUB and left the
  # workflow path uncovered.
  *headRefName*)      ${opts.headRefAnswerEmpty ? ':' : `jq -r --arg n "$prnum" '.[] | select(.number == ($n | tonumber)) | .head.ref' "$(dirname "$0")/rest.json"`} ;;
  *"--disable-auto"*) exit ${opts.disarmFails ? 1 : 0} ;;
  *)                  : ;;
esac
`;
    // Payloads go in files or env vars, never interpolated into the script: `$` or backticks in a
    // head ref would expand.
    writeFileSync(join(binDir, 'rest.json'), JSON.stringify(restPrs));
    writeFileSync(join(binDir, 'ghlist.json'), JSON.stringify(ghListPrs));
    writeFileSync(join(binDir, 'armed.txt'), opts.armedAnswer ?? (opts.armed ? 'yes' : 'no'));
    const ghPath = join(binDir, 'gh');
    writeFileSync(ghPath, ghStub);
    chmodSync(ghPath, 0o755);

    return { cwd, ghLog, tip, binDir };
  }

  function run(fx: ReturnType<typeof fixture>): Run {
    const stubDir = fx.binDir;
    let status = 0;
    let output = '';
    try {
      output = execFileSync('bash', ['-c', disarmShell()], {
        cwd: fx.cwd,
        encoding: 'utf8',
        timeout: CONTENDED_CASE_TIMEOUT_MS,
        env: {
          ...process.env,
          ...GIT_ENV,
          PATH: `${stubDir}:${process.env['PATH'] ?? ''}`,
          GH_LOG: fx.ghLog,
          GH_TOKEN: 'x',
          REPO: 'go-to-k/cdkd',
        },
        stdio: 'pipe',
      });
    } catch (error) {
      const e = error as { status?: number; stdout?: string; stderr?: string };
      status = e.status ?? 1;
      output = `${e.stdout ?? ''}${e.stderr ?? ''}`;
    }
    let ghCalls: string[] = [];
    try {
      ghCalls = readFileSync(fx.ghLog, 'utf8').split('\n').filter(Boolean);
    } catch {
      ghCalls = [];
    }
    return { status, output, ghCalls };
  }

  const disarmed = (r: Run) => r.ghCalls.some((c) => c.includes('--disable-auto'));
  const commented = (r: Run) => r.ghCalls.some((c) => c.includes('pr comment'));

  /**
   * Parse argv, not substrings: the comment body embeds commit SHAs that can contain a PR number's
   * digits.
   */
  const targetedPrs = (r: Run): string[] =>
    r.ghCalls.flatMap((c) => {
      const m = /^pr (?:view|merge|comment) (\d+)\b/.exec(c);
      return m ? [m[1] as string] : [];
    });

  it('leaves a current release PR alone', () => {
    const r = run(fixture({ stale: false, armed: true }));
    expect(r.status).toBe(0);
    expect(r.output).toContain('is current with main');
    expect(disarmed(r)).toBe(false);
    expect(commented(r)).toBe(false);
  });

  it('disarms and comments when main moved CHANGELOG.md past an armed PR', () => {
    const fx = fixture({ stale: true, armed: true });
    const r = run(fx);
    expect(r.status).toBe(0);
    expect(disarmed(r)).toBe(true);
    expect(commented(r)).toBe(true);
    expect(r.output).toContain(CHANGELOG);
    expect(r.output).toContain(fx.tip);
  });

  it('disarms when main moved the MANIFEST past an armed PR', () => {
    const fx = fixture({ stale: true, armed: true, lastFile: MANIFEST });
    const r = run(fx);
    expect(disarmed(r)).toBe(true);
    expect(r.output).toContain(MANIFEST);
    expect(r.output).not.toContain(`${CHANGELOG} (main:`);
  });

  it('does not comment on a stale PR that is not armed', () => {
    const r = run(fixture({ stale: true, armed: false }));
    expect(r.status).toBe(0);
    expect(disarmed(r)).toBe(false);
    expect(commented(r)).toBe(false);
    expect(r.output).toContain('not armed');
  });

  it('does nothing when no release PR is open', () => {
    const r = run(fixture({ stale: true, armed: true, noReleasePr: true }));
    expect(r.status).toBe(0);
    expect(r.output).toContain('No standing release PR');
    expect(disarmed(r)).toBe(false);
  });

  it('ignores a FORK PR whose head branch carries the release prefix', () => {
    const fx = fixture({
      stale: true,
      armed: true,
      openPrs: [
        { number: 99, headRef: RELEASE_BRANCH, fork: true },
        { number: 42, headRef: RELEASE_BRANCH, fork: false },
      ],
    });
    const r = run(fx);
    expect(r.status).toBe(0);
    expect(disarmed(r)).toBe(true);
    expect(targetedPrs(r)).toContain('42');
    expect(targetedPrs(r)).not.toContain('99');
  });

  it('still finds the release PR behind 40 unrelated fork PRs', () => {
    // Must exceed `gh pr list`'s default 30-item page, which `--jq` filters client-side.
    const noise = Array.from({ length: 40 }, (_, i) => ({
      number: 1000 + i,
      headRef: `feat/noise-${i}`,
      fork: true,
    }));
    const fx = fixture({
      stale: true,
      armed: true,
      openPrs: [...noise, { number: 42, headRef: RELEASE_BRANCH, fork: false }],
    });
    const r = run(fx);
    expect(r.status).toBe(0);
    expect(r.output).not.toContain('No standing release PR');
    expect(disarmed(r)).toBe(true);
    expect(targetedPrs(r)).toContain('42');
  });

  it('refuses rather than guessing when two same-repo release PRs are open', () => {
    const r = run(
      fixture({
        stale: true,
        armed: true,
        openPrs: [
          { number: 43, headRef: `${RELEASE_BRANCH}--components--x`, fork: false },
          { number: 42, headRef: RELEASE_BRANCH, fork: false },
        ],
      })
    );
    expect(r.status).not.toBe(0);
    expect(r.output).toContain('found 2 open same-repo release PRs');
    expect(disarmed(r)).toBe(false);
  });

  it('fails closed when the auto-merge state cannot be read', () => {
    const r = run(fixture({ stale: true, armed: true, armedAnswer: '' }));
    expect(r.status).not.toBe(0);
    expect(r.output).toContain('could not read auto-merge state');
    expect(disarmed(r)).toBe(false);
  });

  it('fails loudly when disarming loses the race it polices', () => {
    const r = run(fixture({ stale: true, armed: true, disarmFails: true }));
    expect(r.status).not.toBe(0);
    expect(r.output).toContain('could not disable auto-merge');
    expect(commented(r)).toBe(false);
  });

  it('fails closed when the head branch cannot be read', () => {
    const r = run(fixture({ stale: true, armed: true, headRefMissing: true }));
    expect(r.status).not.toBe(0);
    expect(r.output).toContain('could not read the head branch');
    expect(disarmed(r)).toBe(false);
  });

  it('fails closed when gh returns no head branch name', () => {
    const r = run(
      fixture({
        stale: true,
        armed: true,
        openPrs: [{ number: 7, headRef: RELEASE_BRANCH, fork: false }],
        headRefAnswerEmpty: true,
      })
    );
    expect(r.status).not.toBe(0);
    expect(r.output).toContain('no usable head branch name');
    expect(disarmed(r)).toBe(false);
  });

  it('does not evaluate a head branch name that carries shell metacharacters', () => {
    // Keep `$(>pwned)`: it passes `git check-ref-format`; `$(touch pwned)` has a space, so GitHub
    // could never return it.
    const hostile = `${RELEASE_BRANCH}$(>pwned)`;
    const fx = fixture({
      stale: true,
      armed: true,
      openPrs: [{ number: 42, headRef: hostile, fork: false }],
    });
    const r = run(fx);
    expect(r.status).not.toBe(0);
    // Pins which failure: exiting before the fetch would satisfy the assertions below vacuously.
    expect(r.output).toContain('could not read the head branch');
    expect(existsSync(join(fx.cwd, 'pwned'))).toBe(false);
    expect(disarmed(r)).toBe(false);
  });

  it('fails closed when an owned file has no history on main', () => {
    const r = run(fixture({ stale: false, armed: true, seedManifest: false }));
    expect(r.status).not.toBe(0);
    expect(r.output).toContain('cannot evaluate staleness');
    expect(r.output).toContain(MANIFEST);
    expect(disarmed(r)).toBe(false);
  });

  describe('the workflow wiring', () => {
    const yml = () => readFileSync(WORKFLOW, 'utf8');

    const STAGE1 = join(repoRoot, '.github', 'workflows', 'release-pr-staleness-armed.yml');
    const stage1 = () => parseYaml(readFileSync(STAGE1, 'utf8')) as StalenessWorkflow;

    it('fires both when main moves and when auto-merge is armed', () => {
      expect(workflow().on?.['push']?.branches).toEqual(['main']);
      expect(stage1().on?.['pull_request']?.types).toEqual(['auto_merge_enabled']);
      const wr = workflow().on?.['workflow_run'] as { workflows?: string[]; types?: string[] };
      expect(wr?.workflows).toEqual([readFileSync(STAGE1, 'utf8').match(/^name: (.+)$/m)?.[1]]);
      expect(wr?.types).toEqual(['completed']);
    });

    it('can actually disarm, from a trigger GitHub still starts', () => {
      expect(Object.keys(workflow().on ?? {}).sort()).toEqual(
        ['push', 'workflow_dispatch', 'workflow_run'].sort()
      );
      expect(workflow().jobs?.['disarm']?.permissions).toEqual({
        contents: 'read',
        'pull-requests': 'write',
      });
      const s1 = stage1() as StalenessWorkflow & { permissions?: unknown };
      expect(s1.permissions).toEqual({});
      const steps = Object.values(s1.jobs ?? {}).flatMap((j) => j.steps ?? []);
      expect(steps.some((st) => st.uses)).toBe(false);
    });

    it('checks out full history and no head code', () => {
      expect(yml()).toContain('fetch-depth: 0');
      expect(yml()).toContain('persist-credentials: false');
      expect(yml()).not.toMatch(/github\.(event\.pull_request\.head|head_ref)/);
    });

    it('checks exactly the files release-please owns', () => {
      const m = /^for f in (.+); do$/m.exec(disarmShell());
      expect(m, "the check's `for f in ...; do` loop is gone").not.toBeNull();
      expect((m as RegExpExecArray)[1]!.trim().split(/\s+/).sort()).toEqual(
        [CHANGELOG, MANIFEST].sort()
      );
    });
  });
});
