import { describe, expect, it, vi } from 'vite-plus/test';
import {
  closedIssueNumbers,
  isTestPath,
  judge,
  main,
  MAX_CLOSING_REFS,
  parseDeclarations,
  type Gh,
} from '../../../scripts/check-pr-class-closure.js';

const REPO = 'go-to-k/cdkd';
const TEST = 'tests/unit/cli/drift-sibling-population.test.ts';

interface Fake {
  body: string;
  files?: string[];
  /** Issue number -> title, `{ title, body }`, `'PR'` for a pull request, or an Error. */
  issues: Record<number, string | { title: string; body: string } | Error>;
  bodyError?: Error;
  filesError?: Error;
}

/** Answers the three `gh api` calls the script makes, and records them. */
function fakeGh(f: Fake): Gh & { calls: string[][] } {
  const calls: string[][] = [];
  const gh = ((args: readonly string[]) => {
    calls.push([...args]);
    const path = args.find((a) => a.startsWith('repos/')) ?? '';
    if (/\/pulls\/\d+$/.test(path)) {
      if (f.bodyError) throw f.bodyError;
      return f.body;
    }
    if (/\/pulls\/\d+\/files$/.test(path)) {
      if (f.filesError) throw f.filesError;
      return (f.files ?? []).join('\n') + '\n';
    }
    const n = Number(/\/issues\/(\d+)$/.exec(path)?.[1]);
    const issue = f.issues[n];
    if (issue === undefined) throw Object.assign(new Error('gh failed'), { stderr: 'HTTP 404' });
    if (issue instanceof Error) throw issue;
    if (issue === 'PR') return JSON.stringify({ title: 'a PR', body: '', pr: true });
    const { title, body } = typeof issue === 'string' ? { title: issue, body: '' } : issue;
    return JSON.stringify({ title, body, pr: false });
  }) as Gh & { calls: string[][] };
  gh.calls = calls;
  return gh;
}

function run(f: Fake): { rc: number; out: string; err: string; gh: ReturnType<typeof fakeGh> } {
  const gh = fakeGh(f);
  let out = '';
  let err = '';
  const o = vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += String(s)), true));
  const e = vi.spyOn(process.stderr, 'write').mockImplementation((s) => ((err += String(s)), true));
  try {
    return { rc: main(['--repo', REPO, '--pr', '1'], gh, {}), out, err, gh };
  } finally {
    o.mockRestore();
    e.mockRestore();
  }
}

const RECURRENCE = { 10: 'fix(drift): x is lost again (Recurrence of #5)' };

describe('closedIssueNumbers', () => {
  it('reads every closing keyword and form, this repo only', () => {
    const body = [
      'Closes #10',
      'fixes: #11',
      'Resolved go-to-k/cdkd#12',
      'close https://github.com/go-to-k/cdkd/issues/13',
      'Fixes go-to-k/cdk-local#99',
      'Refs #98',
      'Closes (#97)',
      'Closes #14abc',
    ].join('\n');
    // `#14abc` reads as 14, as pr-inherit-issue-labels.yml's grep reads it.
    expect(closedIssueNumbers(body, REPO)).toEqual([10, 11, 12, 13, 14]);
  });
});

describe('isTestPath', () => {
  it.each([
    [TEST, true],
    ['tests/unit/types/x.test-d.ts', true],
    ['tests/unit/scripts/cfn-verdict-population-8241.test.ts', true],
    ['src/cli/commands/drift.ts', false],
    ['tests/unit/helpers/fake.ts', false],
    ['scripts/x.test.ts', false],
  ])('%s -> %s', (p, want) => expect(isTestPath(p)).toBe(want));
});

describe('parseDeclarations', () => {
  it('takes the first token, strips backticks and a bullet, and reads none forms', () => {
    const d = parseDeclarations(
      [
        `Class-closure-test: \`${TEST}\` (the population)`,
        `- Class-closure-test: ./tests/unit/a.test.ts`,
        'Class-closure-test: `tests/unit/b.test.ts`.',
        'Class-closure-test: tests/unit/c.test.ts;',
        'Class-closure-test: none \u2014 the class is one write site',
        'Class-closure-test: none -- another reason',
        'Class-closure-test: none',
        'Some prose that mentions Class-closure-test: inline is not a line',
      ].join('\r\n'),
    );
    expect(d.paths).toEqual([TEST, 'tests/unit/a.test.ts', 'tests/unit/b.test.ts', 'tests/unit/c.test.ts']);
    expect(d.noneReasons).toEqual(['the class is one write site', 'another reason', '']);
  });
});

describe('judge', () => {
  it('is not triggered without a recurrence', () => {
    expect(judge({ paths: [], noneReasons: [] }, [], []).ok).toBe(true);
  });
  it('fails a path not in the diff, and a non-test path, naming each', () => {
    const v = judge({ paths: [TEST, 'src/a.ts'], noneReasons: [] }, [10], ['src/a.ts']);
    expect(v.ok).toBe(false);
    expect(v.problems.join('\n')).toContain(`\`${TEST}\` is not added or modified`);
    expect(v.problems.join('\n')).toContain('`src/a.ts` is not a test file');
  });
  it('one bad path fails even beside a good one', () => {
    const v = judge({ paths: [TEST, 'tests/unit/b.test.ts'], noneReasons: [] }, [10], [TEST]);
    expect(v.ok).toBe(false);
  });
});

describe('main (CLI over gh)', () => {
  it('passes a PR that closes no recurrence without reading its files', () => {
    const r = run({ body: 'Closes #20', issues: { 20: 'fix: something' } });
    expect(r.rc).toBe(0);
    expect(r.gh.calls.some((c) => c.some((a) => a.endsWith('/files')))).toBe(false);
  });

  it('fails a recurrence with no key, naming the issue and §5-b', () => {
    const r = run({ body: 'Closes #10\n\nNo key here.', files: [TEST], issues: RECURRENCE });
    expect(r.rc).toBe(1);
    expect(r.err).toContain('#10');
    expect(r.err).toContain('implement.md §5-b');
    expect(r.err).toContain('no `Class-closure-test: <test path>` line');
  });

  it('passes a recurrence whose named test the PR adds', () => {
    const r = run({
      body: `Closes #10\n\nClass-closure-test: ${TEST}`,
      files: ['src/x.ts', TEST],
      issues: RECURRENCE,
    });
    expect(r.rc).toBe(0);
    expect(r.out).toContain('passed for #10');
  });

  it('fails a named path the diff does not carry', () => {
    const r = run({ body: `Closes #10\nClass-closure-test: ${TEST}`, files: ['src/x.ts'], issues: RECURRENCE });
    expect(r.rc).toBe(1);
    expect(r.err).toContain('is not added or modified by this PR');
  });

  it('fails a non-test path even when it is in the diff', () => {
    const r = run({ body: 'Closes #10\nClass-closure-test: src/x.ts', files: ['src/x.ts'], issues: RECURRENCE });
    expect(r.rc).toBe(1);
    expect(r.err).toContain('is not a test file');
  });

  it('triggers on an issue whose BODY alone says recurrence of #N', () => {
    const issues = { 10: { title: 'fix: x is lost', body: 'Steps...\n\nThis is a recurrence of #5.' } };
    const r = run({ body: 'Closes #10', files: [TEST], issues });
    expect(r.rc).toBe(1);
    expect(r.err).toContain('closes #10,');
    const ok = run({ body: `Closes #10\nClass-closure-test: \`${TEST}\`.`, files: [TEST], issues });
    expect(ok.rc).toBe(0);
  });

  it('does not trigger on a body that only mentions recurrence without #N', () => {
    const issues = { 10: { title: 'fix: x', body: 'Not a recurrence; first report.' } };
    expect(run({ body: 'Closes #10', issues }).rc).toBe(0);
  });

  it('judges every closed issue: one recurrence among several triggers it', () => {
    const r = run({
      body: 'Closes #20\nCloses #10\nFixes #30',
      files: [TEST],
      issues: { ...RECURRENCE, 20: 'fix: a', 30: 'PR' },
    });
    expect(r.rc).toBe(1);
    expect(r.err).toContain('closes #10,');
    expect(r.err).not.toContain('#20');
  });

  it('accepts `none \u2014 <reason>` and refuses `none` with no reason', () => {
    const ok = run({ body: 'Closes #10\nClass-closure-test: none \u2014 one write site', files: [], issues: RECURRENCE });
    expect(ok.rc).toBe(0);
    const bare = run({ body: 'Closes #10\nClass-closure-test: none \u2014 ', files: [], issues: RECURRENCE });
    expect(bare.rc).toBe(1);
    expect(bare.err).toContain('needs a reason');
  });

  it('fails CLOSED on an unreadable closed issue', () => {
    const r = run({ body: 'Closes #10', issues: { 10: Object.assign(new Error('x'), { stderr: 'HTTP 403: rate limit' }) } });
    expect(r.rc).toBe(1);
    expect(r.err).toContain('could not read closed issue #10');
    expect(r.err).toContain('rate limit');
  });

  it('fails CLOSED on an unreadable PR body or file list', () => {
    expect(run({ body: '', bodyError: new Error('down'), issues: {} }).rc).toBe(1);
    const r = run({ body: 'Closes #10', filesError: new Error('down'), issues: RECURRENCE });
    expect(r.rc).toBe(1);
    expect(r.err).toContain('changed files');
  });

  it('refuses more closing references than it reads', () => {
    const many = Array.from({ length: MAX_CLOSING_REFS + 1 }, (_, i) => `Closes #${i + 100}`).join('\n');
    expect(run({ body: many, issues: {} }).rc).toBe(1);
  });

  it('folds a forged line break out of an echoed path', () => {
    const r = run({
      body: 'Closes #10\nClass-closure-test: tests/a\u0085::stop-commands::x.test.ts',
      files: [],
      issues: RECURRENCE,
    });
    expect(r.rc).toBe(1);
    expect(r.err.trimEnd().split('\n')).toHaveLength(1);
  });
});
