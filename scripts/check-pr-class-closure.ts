/**
 * A PR that closes a RECURRENCE names the test that closes its class.
 *
 * `implement.md` §5-b: a recurrence proves a class, and the PR owes three
 * things, the third being a GENERATED invariant test over the class's input
 * space. Prose alone failed three times (#7037, the #7823 family, #8605 /
 * PR #8611), so this is the CI half (AGENTS.md Tooling Policy rule 1).
 *
 * Trigger: the PR body closes (GitHub's closing grammar) an issue whose TITLE
 * or BODY contains `recurrence of #` (case-insensitive; `filing.md` puts it in
 * both). A class proved only by a review-found sibling has no mechanical
 * trigger and stays with the reviewer.
 * Requirement: the body carries `Class-closure-test: <path>` lines, every named
 * path is a test file (`tests/**` ending `.test.ts` / `.test-d.ts`) the PR adds
 * or modifies -- or one `Class-closure-test: none <sep> <reason>` line with a
 * non-empty reason, which the reviewer judges.
 *
 * Tooling Policy rule 2: the check reads ONE declared key and verifies the named
 * file is in the diff; it never counts phrases or pins other wording.
 *
 * Fails closed: an unreadable PR, file list or closed issue is an error, never a
 * pass. A closing reference to a PULL REQUEST is skipped (it is not an issue).
 */
import { foldAnnotationText } from './annotation-text.ts';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

export const KEY = 'Class-closure-test';
export const MAX_CLOSING_REFS = 20;
const POINTER = '.agents/skills/work-issues/references/implement.md §5-b';

/**
 * Same grammar as `pr-inherit-issue-labels.yml`'s grep: `#N`, `owner/repo#N`, or
 * the issue URL, THIS repo only; the leading digits are the number, as its
 * `grep -oE '[0-9]+$'` over the match reads them (`Closes #123abc` -> 123).
 */
export function closedIssueNumbers(body: string, repo: string): number[] {
  const r = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(
    String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b\s*:?\s+(?:https://github\.com/${r}/issues/|${r}#|#)(\d+)`,
    'gi',
  );
  const out = new Set<number>();
  for (const m of body.matchAll(re)) out.add(Number(m[1]));
  return [...out].sort((a, b) => a - b);
}

/** Applied to an issue's title and to its body. */
export function mentionsRecurrence(text: string): boolean {
  return /recurrence of #/i.test(text);
}

export function isTestPath(p: string): boolean {
  return p.startsWith('tests/') && /\.test(?:-d)?\.ts$/.test(p);
}

export interface ClosureDecl {
  /** Named paths, one per line (the first token of the value, backticks stripped). */
  paths: string[];
  /** Reasons of `none <sep> <reason>` lines; an empty string means the reason was missing. */
  noneReasons: string[];
}

/** Read every `Class-closure-test:` line (an optional `-` / `*` bullet is allowed). */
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
    // A path may sit in backticks with prose punctuation after it: `tests/x.test.ts`.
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
  /** Recurrence issues the body closes (the trigger); empty means not triggered. */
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

/** Runs `gh` with these args and returns stdout; throws on failure. Injected by tests. */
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
  let body: string;
  try {
    body = gh(['api', `repos/${repo}/pulls/${pr}`, '--jq', '.body // ""']);
  } catch (e) {
    process.stderr.write(`::error::could not read PR #${pr}: ${errText(e)}\n`);
    return 1;
  }
  const refs = closedIssueNumbers(body, repo);
  if (refs.length > MAX_CLOSING_REFS) {
    process.stderr.write(
      `::error::the PR body has ${refs.length} closing references; at most ${MAX_CLOSING_REFS} are read.\n`,
    );
    return 1;
  }
  const recurrences: number[] = [];
  for (const n of refs) {
    let info: { title?: unknown; body?: unknown; pr?: unknown };
    try {
      info = JSON.parse(
        gh(['api', `repos/${repo}/issues/${n}`, '--jq', '{title, body: (.body // ""), pr: (.pull_request != null)}']),
      ) as typeof info;
    } catch (e) {
      process.stderr.write(
        `::error::could not read closed issue #${n}, so whether it is a recurrence is unknown: ${errText(e)}\n`,
      );
      return 1;
    }
    if (info.pr === true) continue;
    if (typeof info.title !== 'string') {
      process.stderr.write(`::error::closed issue #${n} returned no title.\n`);
      return 1;
    }
    const issueBody = typeof info.body === 'string' ? info.body : '';
    if (mentionsRecurrence(info.title) || mentionsRecurrence(issueBody)) recurrences.push(n);
  }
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

/** Realpath comparison: `argv[1]` keeps a symlink that `import.meta.url` resolves. */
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
