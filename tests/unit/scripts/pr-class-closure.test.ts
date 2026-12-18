import { describe, expect, it, vi } from 'vite-plus/test';
import {
  isTestPath,
  judge,
  main,
  MAX_CLOSING_REFS,
  parseDeclarations,
  parseSnapshot,
  type Gh,
} from '../../../scripts/check-pr-class-closure.js';

const REPO = 'go-to-k/cdkd';
const TEST = 'tests/unit/cli/drift-sibling-population.test.ts';

interface Fake {
  body: string;
  files?: string[];
  /**
   * The issues GitHub's `closingIssuesReferences` resolves for the PR: number ->
   * title or `{ title, body }`. Deliberately independent of `body`, as GitHub's
   * resolution is: a quoted `closes #N` in the body is not in it.
   */
  issues: Record<number, string | { title: string; body: string }>;
  totalCount?: number;
  /** Replaces the GraphQL answer outright (an error, or a malformed document). */
  gql?: Error | string;
  filesError?: Error;
}

/** Answers the GraphQL call and the files call the script makes, and records them. */
function fakeGh(f: Fake): Gh & { calls: string[][] } {
  const calls: string[][] = [];
  const gh = ((args: readonly string[]) => {
    calls.push([...args]);
    if (args[1] === 'graphql') {
      if (f.gql instanceof Error) throw f.gql;
      if (typeof f.gql === 'string') return f.gql;
      const nodes = Object.entries(f.issues).map(([n, i]) => ({
        number: Number(n),
        ...(typeof i === 'string' ? { title: i, body: '' } : i),
      }));
      return JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              body: f.body,
              closingIssuesReferences: { totalCount: f.totalCount ?? nodes.length, nodes },
            },
          },
        },
      });
    }
    if (args.some((x) => x.endsWith('/files'))) {
      if (f.filesError) throw f.filesError;
      return (f.files ?? []).join('\n') + '\n';
    }
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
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

describe('parseSnapshot', () => {
  it('fails closed on GraphQL errors, a missing PR, or a missing reference list', () => {
    expect(() => parseSnapshot(JSON.stringify({ errors: [{ message: 'x' }] }))).toThrow(/GraphQL/);
    expect(() =>
      parseSnapshot(JSON.stringify({ data: { repository: { pullRequest: null } } })),
    ).toThrow();
    expect(() =>
      parseSnapshot(JSON.stringify({ data: { repository: { pullRequest: { body: '' } } } })),
    ).toThrow(/closingIssuesReferences/);
  });

  it('fails closed on a null or title-less node (an issue the token cannot read)', () => {
    const snapshot = (nodes: unknown[]) =>
      JSON.stringify({
        data: {
          repository: {
            pullRequest: { body: '', closingIssuesReferences: { totalCount: nodes.length, nodes } },
          },
        },
      });
    expect(() => parseSnapshot(snapshot([null]))).toThrow();
    expect(() => parseSnapshot(snapshot([{ number: 3, body: '' }]))).toThrow();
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
    expect(r.out).toContain('1 closing reference(s)');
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

  it('a closes #N quoted in prose or a code fence does not trigger: GitHub resolves none', () => {
    const body = [
      'The probe printed: "This PR closes #10, a recurrence".',
      '```',
      'Closes #10',
      '```',
    ].join('\n');
    const r = run({ body, issues: {} });
    expect(r.rc).toBe(0);
    expect(r.out).toContain('0 closing reference(s)');
  });

  it('a real closing reference triggers whatever the body text says', () => {
    // GitHub's resolution is the authority: the set decides, not the body text.
    const r = run({ body: '', files: [TEST], issues: RECURRENCE });
    expect(r.rc).toBe(1);
    expect(r.err).toContain('closes #10,');
  });

  it('judges every closed issue: one recurrence among several triggers it', () => {
    const r = run({
      body: 'Closes #20\nCloses #10',
      files: [TEST],
      issues: { ...RECURRENCE, 20: 'fix: a' },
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

  it('fails CLOSED when the PR and its closed issues cannot be read', () => {
    const gql = Object.assign(new Error('x'), { stderr: 'HTTP 403: rate limit' });
    const r = run({ body: '', issues: {}, gql });
    expect(r.rc).toBe(1);
    expect(r.err).toContain('could not read PR #1 and the issues it closes');
    expect(r.err).toContain('rate limit');
    expect(run({ body: '', issues: {}, gql: 'not json' }).rc).toBe(1);
  });

  it('fails CLOSED on an unreadable file list', () => {
    const r = run({ body: 'Closes #10', filesError: new Error('down'), issues: RECURRENCE });
    expect(r.rc).toBe(1);
    expect(r.err).toContain('changed files');
  });

  it('refuses more closing references than it reads', () => {
    const r = run({ body: '', issues: { 20: 'fix: a' }, totalCount: MAX_CLOSING_REFS + 1 });
    expect(r.rc).toBe(1);
    expect(r.err).toContain(`at most ${MAX_CLOSING_REFS} are read`);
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
