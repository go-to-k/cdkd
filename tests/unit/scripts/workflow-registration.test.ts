import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vite-plus/test';

const REPO_ROOT = join(import.meta.dirname, '../../..');
const wf = (name: string): Record<string, unknown> =>
  parse(readFileSync(join(REPO_ROOT, '.github/workflows', name), 'utf8')) as Record<string, unknown>;

interface Expected {
  readonly file: string;
  readonly events: readonly string[];
  readonly types: Readonly<Record<string, readonly string[]>>;
  readonly jobs: readonly string[];
  readonly scripts: readonly string[];
  /** Per job key: the `if:` expression, or `null` for no `if:`. Every job needs an entry. */
  readonly jobIfs: Readonly<Record<string, string | null>>;
}

const EXPECTED: readonly Expected[] = [
  {
    file: 'pr-content-checks.yml',
    events: ['pull_request'],
    types: { pull_request: ['opened', 'synchronize', 'reopened', 'edited'] },
    jobs: ['pr-content', 'class-closure'],
    scripts: ['scripts/check-pr-non-english-text.ts', 'scripts/check-pr-class-closure.ts'],
    jobIfs: {
      'pr-content': null,
      'class-closure':
        "${{ !(github.head_ref == 'release-please--branches--main--components--cli' " +
        '&& github.event.pull_request.head.repo.full_name == github.repository) }}',
    },
  },
  {
    file: 'pr-title-check.yml',
    events: ['pull_request'],
    types: { pull_request: ['opened', 'edited', 'synchronize', 'reopened'] },
    jobs: ['check', 'prefix-scope'],
    scripts: ['scripts/check-pr-title-prefix-scope.ts'],
    jobIfs: { check: null, 'prefix-scope': null },
  },
  {
    file: 'issue-conventions.yml',
    events: ['issues', 'issue_comment', 'pull_request'],
    types: {
      issues: ['opened', 'edited'],
      issue_comment: ['created', 'edited'],
      pull_request: ['opened', 'edited', 'synchronize', 'reopened'],
    },
    jobs: ['english-issue', 'english-pr', 'classification-labels'],
    scripts: [
      'scripts/check-gh-body-english.ts',
      'scripts/check-issue-classification-labels.ts',
    ],
    jobIfs: {
      'english-issue':
        "(github.event_name == 'issues' || github.event_name == 'issue_comment') && " +
        "github.event.sender.type != 'Bot'",
      'english-pr': "github.event_name == 'pull_request'",
      'classification-labels': "github.event_name == 'issues'",
    },
  },
];

const norm = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim();

describe('the CI checks on GitHub artifacts are still wired up', () => {
  it.each(EXPECTED.map((e) => [e.file, e] as const))('%s declares its jobs', (_name, expected) => {
    const doc = wf(expected.file);
    expect(Object.keys((doc['jobs'] ?? {}) as object).sort()).toEqual([...expected.jobs].sort());
  });

  it.each(EXPECTED.map((e) => [e.file, e] as const))(
    '%s subscribes to every event that can change what it checks',
    (_name, expected) => {
      const doc = wf(expected.file);
      // YAML 1.1 parses the `on:` key as boolean true, so read both.
      const on = (doc['on'] ?? doc[true as unknown as string]) as Record<string, unknown>;
      expect(Object.keys(on ?? {}).sort()).toEqual([...expected.events].sort());

      for (const [event, types] of Object.entries(expected.types)) {
        const decl = (on?.[event] ?? {}) as { types?: string[] };
        expect(decl.types?.slice().sort(), `${expected.file} ${event} types`).toEqual(
          [...types].sort(),
        );
      }
    },
  );

  it.each(EXPECTED.map((e) => [e.file, e] as const))(
    '%s still invokes each script it exists to run',
    (_name, expected) => {
      // Match parsed `run` steps, not raw file text, which comments naming the script would
      // satisfy.
      const doc = wf(expected.file);
      const jobs = doc['jobs'] as Record<string, { steps?: Array<Record<string, unknown>> }>;
      const runs = Object.values(jobs)
        .flatMap((j) => j.steps ?? [])
        .map((st) => String(st['run'] ?? ''))
        .join('\n')
        // Strip shell comments, including mid-line ones, so a commented-out invocation does not
        // count.
        .split('\n')
        .map((l) => l.replace(/#.*$/, ''))
        .join('\n');
      for (const script of expected.scripts) {
        const invoked = new RegExp(
          String.raw`(^|\n)[^\n]*\bnode\b[^\n]*\s${script.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\s|$)`,
          'm',
        );
        expect(
          invoked.test(runs),
          `${expected.file} must RUN ${script} in a step, not merely mention it`,
        ).toBe(true);
      }
    },
  );

  it.each(EXPECTED.map((e) => [e.file, e] as const))(
    '%s pins the condition on every job',
    (_name, expected) => {
      const doc = wf(expected.file);
      const jobs = doc['jobs'] as Record<string, { if?: unknown }>;

      expect(Object.keys(expected.jobIfs).sort(), `${expected.file} jobIfs coverage`).toEqual(
        Object.keys(jobs).sort(),
      );

      for (const [key, want] of Object.entries(expected.jobIfs)) {
        const got = jobs[key]?.['if'];
        if (want === null) {
          expect(got, `${expected.file}:${key} must run unconditionally`).toBeUndefined();
        } else {
          expect(norm(got), `${expected.file}:${key} if:`).toBe(norm(want));
        }
      }
    },
  );

  it('the Bot-sender filter exists in BOTH halves, and only where it belongs', () => {
    // Unfiltered, the check re-triggers on its own bot comments; the `if:` and `isBotSender` must
    // agree.
    const doc = wf('issue-conventions.yml');
    const jobs = doc['jobs'] as Record<
      string,
      { if?: unknown; steps?: Array<Record<string, unknown>> }
    >;

    expect(norm(jobs['english-issue']?.['if'])).toContain("github.event.sender.type != 'Bot'");

    const envOf = (job: string, stepName: string): Record<string, unknown> => {
      const step = (jobs[job]?.steps ?? []).find((st) => String(st['name'] ?? '') === stepName);
      expect(step, `${job} must have a step named ${stepName}`).toBeDefined();
      return (step?.['env'] ?? {}) as Record<string, unknown>;
    };

    expect(
      norm(envOf('english-issue', 'Check for non-English text')['SENDER_TYPE']),
      'english-issue must hand the sender type to the script',
    ).toBe('${{ github.event.sender.type }}');

    // PR jobs post no comment, so they must not skip bot senders; check all three env scopes.
    const prJob = jobs['english-pr'] as { env?: Record<string, unknown> } | undefined;
    const wfEnv = (doc['env'] ?? {}) as Record<string, unknown>;
    expect(
      envOf('english-pr', 'Check the PR title and body for non-English text')['SENDER_TYPE'],
      'english-pr must NOT skip bot senders -- it posts no comment, so there is no loop',
    ).toBeUndefined();
    expect(prJob?.env?.['SENDER_TYPE'], 'nor at english-pr JOB scope').toBeUndefined();
    expect(wfEnv['SENDER_TYPE'], 'nor at WORKFLOW scope').toBeUndefined();
  });

  it('the content check in pr-content-checks runs even when a prerequisite fails', () => {
    const doc = wf('pr-content-checks.yml');
    const jobs = doc['jobs'] as Record<string, { steps?: Array<Record<string, unknown>> }>;
    const steps = jobs['pr-content']?.steps ?? [];

    // Check `uses:` steps too: a skipped `setup-vp` leaves the check on the runner's own Node.
    const name = (st: Record<string, unknown>): string =>
      String(st['name'] ?? st['uses'] ?? '').split('@')[0] ?? '';

    const names = steps.map(name);
    expect([...names].sort(), 'pr-content step set').toEqual(
      [
        'actions/checkout',
        'fetch the PR head as data',
        'voidzero-dev/setup-vp',
        'non-English writing-system or hidden characters in the PR diff',
      ].sort(),
    );
    const at = (n: string): number => names.indexOf(n);
    expect(at('actions/checkout'), 'the checkout supplies the checker').toBe(0);
    expect(at('fetch the PR head as data')).toBeLessThan(at('voidzero-dev/setup-vp'));
    expect(
      at('voidzero-dev/setup-vp'),
      'node must be set up before any checker runs',
    ).toBeLessThan(at('non-English writing-system or hidden characters in the PR diff'));

    const PREREQUISITES = new Set(['actions/checkout', 'fetch the PR head as data']);
    for (const st of steps.filter((x) => PREREQUISITES.has(name(x)))) {
      expect(st['if'], `${name(st)} is a prerequisite and must carry no if:`).toBeUndefined();
    }
    for (const st of steps.filter((x) => !PREREQUISITES.has(name(x)))) {
      expect(
        norm(st['if']),
        `pr-content step "${name(st)}" must run even after a sibling fails`,
      ).toBe('${{ !cancelled() }}');
    }
  });

  it('each job holds exactly the permissions its checks need', () => {
    // A job-level `permissions` block replaces the workflow's, so `contents: read` must be
    // restated.
    const doc = wf('pr-content-checks.yml');
    const jobs = doc['jobs'] as Record<string, { permissions?: Record<string, unknown> }>;
    expect(jobs['pr-content']?.permissions).toEqual({ contents: 'read' });
    expect(jobs['class-closure']?.permissions).toEqual({
      contents: 'read',
      issues: 'read',
      'pull-requests': 'read',
    });
    expect(doc['permissions']).toEqual({});
  });

  it('every reader of a report file is one of the two allowed readers', () => {
    const REPORTS = ['report.md', 'conflict.md', 'comment.md'];
    const dir = join(import.meta.dirname, '../../../.github/workflows');
    const offenders: string[] = [];

    for (const file of readdirSync(dir).filter((f) => f.endsWith('.yml'))) {
      const doc = wf(file);
      const jobs = (doc['jobs'] ?? {}) as Record<
        string,
        { steps?: Array<Record<string, unknown>> }
      >;
      const runs = Object.values(jobs)
        .flatMap((j) => j.steps ?? [])
        .map((st) => String(st['run'] ?? ''))
        .join('\n')
        .split('\n')
        .map((l) => l.replace(/#.*$/, ''))
        .filter((l) => l.trim() !== '');

      for (const line of runs) {
        for (const report of REPORTS) {
          if (!line.includes(report)) continue;
          const writes = new RegExp(String.raw`>\s*${report}\b`).test(line);
          const prefixed = line.includes(`sed 's/^/| /' ${report}`);
          const posted = new RegExp(String.raw`-F body=@${report}\b`).test(line);
          if (!writes && !prefixed && !posted) {
            offenders.push(`${file}: ${line.trim()}`);
          }
        }
      }
    }
    expect(offenders, 'a report file is read by something other than the log prefix or the comment post').toEqual([]);
  });

  it('every report a workflow prints carries a non-whitespace prefix', () => {
    const doc = wf('issue-conventions.yml');
    const jobs = doc['jobs'] as Record<string, { steps?: Array<Record<string, unknown>> }>;
    const runs = Object.values(jobs)
      .flatMap((j) => j.steps ?? [])
      .map((st) => String(st['run'] ?? ''))
      .join('\n');
    expect(runs, 'the log prefix must be the `| ` form').toContain("sed 's/^/| /'");
  });

  it('every checker script a workflow names actually exists', () => {
    for (const expected of EXPECTED) {
      for (const script of expected.scripts) {
        expect(() => readFileSync(join(REPO_ROOT, script), 'utf8')).not.toThrow();
      }
    }
  });

  it('a PR-judging job takes its checker from base on a FORK and from head otherwise', () => {
    // Forks take the checker from base (never their own); others from head, so a new checker can
    // pass.
    const WANT =
      "${{ github.event.pull_request.head.repo.full_name == github.repository " +
      '&& github.event.pull_request.head.sha ' +
      '|| github.event.pull_request.base.sha }}';
    for (const [file, job] of [
      ['pr-content-checks.yml', 'pr-content'],
      ['pr-content-checks.yml', 'class-closure'],
      ['pr-title-check.yml', 'prefix-scope'],
      ['issue-conventions.yml', 'english-pr'],
    ] as const) {
      const doc = wf(file);
      const jobs = doc['jobs'] as Record<string, { steps?: Array<Record<string, unknown>> }>;
      const steps = jobs[job]?.steps ?? [];
      const checkout = steps.find((st) => String(st['uses'] ?? '').includes('actions/checkout'));
      expect(checkout, `${file}:${job} must check out`).toBeDefined();
      const ref = (checkout?.['with'] as Record<string, unknown> | undefined)?.['ref'];
      expect(norm(ref), `${file}:${job} checkout ref`).toBe(norm(WANT));
    }
  });
});
