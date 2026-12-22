/** Fails closed: an unreadable PR, file list or closed issue is an error, never a pass. */
import { foldAnnotationText } from './annotation-text.ts';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

export const KEY = 'Class-closure-test';
export const MAX_CLOSING_REFS = 25;
const POINTER = '.agents/skills/work-issues/references/implement.md §5-b';

export interface ClosingIssue {
  number: number;
  title: string;
  body: string;
}

export interface PrSnapshot {
  body: string;
  closing: ClosingIssue[];
}

export const QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      body
      closingIssuesReferences(first: ${MAX_CLOSING_REFS}) {
        totalCount
        nodes { number title body }
      }
    }
  }
}`;

/**
 * Use GitHub's `closingIssuesReferences`: a regex over the body cannot tell a quoted `closes #N`
 * from a real one. Fails closed.
 */
export function parseSnapshot(json: string): PrSnapshot {
  const raw = JSON.parse(json) as {
    errors?: unknown;
    data?: { repository?: { pullRequest?: unknown } | null } | null;
  };
  if (raw.errors) throw new Error(`GraphQL errors: ${JSON.stringify(raw.errors)}`);
  const pr = raw.data?.repository?.pullRequest as
    | {
        body?: unknown;
        closingIssuesReferences?: { totalCount?: unknown; nodes?: unknown } | null;
      }
    | null
    | undefined;
  if (!pr) throw new Error('no pullRequest in the response');
  const refs = pr.closingIssuesReferences;
  if (!refs || !Array.isArray(refs.nodes) || typeof refs.totalCount !== 'number') {
    throw new Error('no closingIssuesReferences in the response');
  }
  if (refs.totalCount > refs.nodes.length) {
    throw new Error(
      `${refs.totalCount} closing references; at most ${MAX_CLOSING_REFS} are read`,
    );
  }
  const closing = refs.nodes.map((n: unknown) => {
    const o = (n ?? {}) as { number?: unknown; title?: unknown; body?: unknown };
    if (typeof o.number !== 'number' || typeof o.title !== 'string') {
      throw new Error('a closing reference has no number or title');
    }
    return { number: o.number, title: o.title, body: typeof o.body === 'string' ? o.body : '' };
  });
  return { body: typeof pr.body === 'string' ? pr.body : '', closing };
}

export function mentionsRecurrence(text: string): boolean {
  return /recurrence of #/i.test(text);
}

export function isTestPath(p: string): boolean {
  return p.startsWith('tests/') && /\.test(?:-d)?\.ts$/.test(p);
}

export interface ClosureDecl {
  paths: string[];
  /** An empty string means the reason was missing. */
  noneReasons: string[];
}

export function parseDeclarations(body: string): ClosureDecl {
  const decl: ClosureDecl = { paths: [], noneReasons: [] };
  const line = new RegExp(String.raw`^\s*(?:[-*]\s+)?${KEY}:[ \t]*(.*)$`, 'gm');
  for (const m of body.replace(/\r\n?/g, '\n').matchAll(line)) {
    const value = (m[1] ?? '').trim();
    const none = /^`?none`?(?:\s*(?:\u2014|\u2013|--|-|:)\s*|\s+|$)(.*)$/i.exec(value);
    if (none) {
      decl.noneReasons.push((none[1] ?? '').trim());
      continue;
    }
    const token = (value.split(/\s+/)[0] ?? '')
      .replace(/[.,;]+$/, '')
      .replace(/^`+|`+$/g, '')
      .replace(/[.,;]+$/, '')
      .replace(/^\.\//, '');
    decl.paths.push(token);
  }
  return decl;
}

export interface Verdict {
  ok: boolean;
  recurrences: number[];
  problems: string[];
}

export function judge(
  decl: ClosureDecl,
  recurrences: readonly number[],
  changedFiles: readonly string[],
): Verdict {
  if (recurrences.length === 0) return { ok: true, recurrences: [], problems: [] };
  const changed = new Set(changedFiles);
  const problems: string[] = [];
  for (const p of decl.paths) {
    if (p === '') problems.push(`a \`${KEY}:\` line names no path`);
    else if (!isTestPath(p))
      problems.push(`\`${p}\` is not a test file (tests/**/*.test.ts or *.test-d.ts)`);
    else if (!changed.has(p)) problems.push(`\`${p}\` is not added or modified by this PR`);
  }
  for (const r of decl.noneReasons) {
    if (r === '') problems.push(`\`${KEY}: none\` needs a reason (\`${KEY}: none — <reason>\`)`);
  }
  const validNone = decl.noneReasons.some((r) => r !== '');
  if (decl.paths.length === 0 && !validNone && problems.length === 0) {
    problems.push(`no \`${KEY}: <test path>\` line in the PR body`);
  }
  return { ok: problems.length === 0, recurrences: [...recurrences], problems };
}

export function formatFailure(v: Verdict): string {
  const issues = v.recurrences.map((n) => `#${n}`).join(', ');
  return (
    `This PR closes ${issues}, a recurrence, so it owes a test that closes the CLASS (${POINTER}). ` +
    v.problems.join('; ') +
    `. Add a line \`${KEY}: tests/<path>.test.ts\` naming the generated invariant test this PR adds or ` +
    `changes, or \`${KEY}: none — <reason>\` for the reviewer to judge.`
  );
}

export type Gh = (args: readonly string[]) => string;

const realGh: Gh = (args) =>
  execFileSync('gh', [...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function argValue(argv: readonly string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

function errText(e: unknown): string {
  const s = (e as { stderr?: unknown }).stderr;
  return foldAnnotationText(String(typeof s === 'string' && s.trim() ? s.trim() : e));
}

export function main(argv: readonly string[], gh: Gh = realGh, env = process.env): number {
  const repo = argValue(argv, '--repo') ?? env['REPO'] ?? '';
  const pr = argValue(argv, '--pr') ?? env['PR_NUMBER'] ?? '';
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^\d+$/.test(pr)) {
    process.stderr.write('::error::usage: check-pr-class-closure.ts --repo <owner/name> --pr <N>\n');
    return 2;
  }
  const [owner, name] = repo.split('/');
  let snap: PrSnapshot;
  try {
    snap = parseSnapshot(
      gh([
        'api',
        'graphql',
        '-f',
        `query=${QUERY}`,
        '-F',
        `owner=${owner}`,
        '-F',
        `name=${name}`,
        '-F',
        `number=${pr}`,
      ]),
    );
  } catch (e) {
    process.stderr.write(
      `::error::could not read PR #${pr} and the issues it closes, so whether it closes a recurrence is unknown: ${errText(e)}\n`,
    );
    return 1;
  }
  const { body } = snap;
  const recurrences = snap.closing
    .filter((i) => mentionsRecurrence(i.title) || mentionsRecurrence(i.body))
    .map((i) => i.number);
  const refs = snap.closing;
  if (recurrences.length === 0) {
    process.stdout.write(`Class-closure check: the PR closes no recurrence (${refs.length} closing reference(s)).\n`);
    return 0;
  }
  let files: string[];
  try {
    files = gh([
      'api',
      '--paginate',
      `repos/${repo}/pulls/${pr}/files`,
      '--jq',
      '.[] | select(.status != "removed") | .filename',
    ])
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
  } catch (e) {
    process.stderr.write(`::error::could not read the changed files of PR #${pr}: ${errText(e)}\n`);
    return 1;
  }
  const v = judge(parseDeclarations(body), recurrences, files);
  if (v.ok) {
    process.stdout.write(
      `Class-closure check passed for ${recurrences.map((n) => `#${n}`).join(', ')}.\n`,
    );
    return 0;
  }
  process.stderr.write(`::error::${foldAnnotationText(formatFailure(v))}\n`);
  return 1;
}

/** Compare realpaths: `argv[1]` keeps a symlink that `import.meta.url` resolves. */
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fileURLToPath(import.meta.url) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  process.exitCode = main(process.argv.slice(2));
}
