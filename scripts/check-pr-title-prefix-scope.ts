/**
 * Checking only the PR title is sound only while merges are squash-only with PR_TITLE subject and
 * BLANK body.
 */

import { foldAnnotationText } from './annotation-text.ts';
import { ENTRIES_DIR, ENTRY_NAME, FRAGMENT_DIR } from './assemble-changelog.ts';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

export const RELEASE_TRIGGERING_PREFIXES = ['feat', 'fix'] as const;

const CONVENTIONAL_HEADER = /^([a-z]+)(\([^)]+\))?!?: /;

const IS_SRC = (f: string) => f.startsWith('src/');
const IS_DOCS = (f: string) =>
  f.startsWith('docs/') || f === 'README.md' || f === 'AGENTS.md' || f.endsWith('/README.md');
const IS_TESTS = (f: string) => f.startsWith('tests/');
const IS_CLAUDE = (f: string) => f.startsWith('.claude/');
const IS_DEPS = (f: string) => f === 'package.json' || f === 'pnpm-lock.yaml';
/**
 * Require the assembler's `ENTRY_NAME`, not just the directory: `.gitkeep` is tracked there and a
 * misnamed file breaks the assembler.
 */
const ENTRIES_PREFIX = `${FRAGMENT_DIR}/${ENTRIES_DIR}/`;
const IS_IN_ENTRIES_DIR = (f: string) => f.startsWith(ENTRIES_PREFIX);
const IS_CHANGELOG_ENTRY = (f: string) => {
  if (!IS_IN_ENTRIES_DIR(f)) return false;
  return ENTRY_NAME.test(f.slice(ENTRIES_PREFIX.length));
};

export type VerdictReason =
  | 'no-title'
  | 'not-conventional'
  | 'revert'
  | 'non-release-prefix'
  | 'src-present'
  | 'changelog-entry-present'
  | 'no-diff'
  | 'no-src';

export interface PrefixScopeVerdict {
  ok: boolean;
  prefix: string | null;
  reason: VerdictReason;
  suggestedPrefix?: string;
  files: string[];
}

export function parseConventionalPrefix(title: string): string | null {
  const subject = title.split('\n', 1)[0] ?? '';
  const m = CONVENTIONAL_HEADER.exec(subject);
  return m ? (m[1] as string) : null;
}

export function hasSrcFile(files: readonly string[]): boolean {
  return files.some(IS_SRC);
}

/**
 * A fragment also justifies `feat:`/`fix:` because a bundled runtime-dependency bump changes the
 * binary with no `src/**` diff.
 */
export function hasChangelogEntry(files: readonly string[]): boolean {
  return files.some(IS_CHANGELOG_ENTRY);
}

export function suggestPrefix(files: readonly string[]): string {
  const all = (p: (f: string) => boolean) => files.length > 0 && files.every(p);
  if (all(IS_DOCS)) return 'docs';
  if (all(IS_TESTS)) return 'test';
  if (all(IS_CLAUDE)) return 'chore';
  if (all(IS_DEPS)) return 'chore(deps)';
  return 'chore';
}

export function checkPrTitlePrefixScope(
  title: string,
  files: readonly string[],
): PrefixScopeVerdict {
  const list = files.filter((f) => f.trim().length > 0);

  if (!title.trim()) return { ok: true, prefix: null, reason: 'no-title', files: list };

  const prefix = parseConventionalPrefix(title);
  if (prefix === null) {
    return { ok: true, prefix: null, reason: 'not-conventional', files: list };
  }
  if (prefix === 'revert') {
    return { ok: true, prefix, reason: 'revert', files: list };
  }
  if (!(RELEASE_TRIGGERING_PREFIXES as readonly string[]).includes(prefix)) {
    return { ok: true, prefix, reason: 'non-release-prefix', files: list };
  }

  if (list.length === 0) {
    return { ok: true, prefix, reason: 'no-diff', files: list };
  }
  if (hasSrcFile(list)) {
    return { ok: true, prefix, reason: 'src-present', files: list };
  }
  if (hasChangelogEntry(list)) {
    return { ok: true, prefix, reason: 'changelog-entry-present', files: list };
  }
  return {
    ok: false,
    prefix,
    reason: 'no-src',
    suggestedPrefix: suggestPrefix(list),
    files: list,
  };
}

export const MAX_LISTED_FILES = 20;

export function formatFailure(v: PrefixScopeVerdict): string {
  // Paths are fork-controlled and may contain CR: fold them so they cannot inject Actions workflow
  // commands.
  const shown = v.files.slice(0, MAX_LISTED_FILES).map((f) => `  - ${foldAnnotationText(f)}`);
  if (v.files.length > MAX_LISTED_FILES) {
    shown.push(`  ...truncated (>${MAX_LISTED_FILES} files)`);
  }
  return [
    `PR title prefix '${v.prefix}:' feeds a release-please version bump AND`,
    `lands in the user-facing CHANGELOG, but the branch diff against origin/main`,
    `contains no file under src/** and no changelog.d/entries/** fragment, so`,
    `nothing in it claims a user-visible behavior change. Under a release-`,
    `triggering prefix it would mislead users reading the release notes.`,
    ``,
    `If the change IS user-visible without touching src/** -- a bump to a`,
    `runtime dependency cdkd bundles is the live case -- write the changelog`,
    `entry AGENTS.md already requires for one, and this check passes.`,
    ``,
    `Branch diff files (no src/**, no changelog.d/entries/** fragment):`,
    ...shown,
    ...(v.files.some(IS_IN_ENTRIES_DIR)
      ? [
          ``,
          `A file under changelog.d/entries/ is listed above but is NOT a`,
          `fragment: the NAME must be <YYYY-MM-DD>-<issue>-<slug>.md, with a`,
          `real calendar month and day and a lowercase-and-digits slug. The`,
          `assembler refuses any other name, so it would not reach the`,
          `changelog either. (.gitkeep is not a fragment.)`,
        ]
      : []),
    ``,
    `Suggested title prefix, IF the change is not user-visible: ${v.suggestedPrefix}:`,
    `Otherwise add the changelog entry and keep '${v.prefix}:'.`,
    ``,
    `Mapping:`,
    `  src/**                                 -> feat: or fix:`,
    `  changelog.d/entries/**                 -> feat: or fix:`,
    `  docs/** / README.md / AGENTS.md        -> docs:`,
    `  tests/** only                          -> test:`,
    `  .claude/** (hook / skill / agent)      -> chore:`,
    `  package.json + pnpm-lock.yaml only     -> chore(deps):`,
    `  build / CI / .gitignore / config       -> chore:`,
    ``,
    `Retitle the PR (the web UI, or:`,
    `  gh api -X PATCH repos/<owner>/<repo>/pulls/<N> -f title="${v.suggestedPrefix}: ...")`,
    `and this check re-runs on the 'edited' event.`,
  ].join('\n');
}

export interface RepoMergeSettings {
  squash_merge_commit_title?: string;
  squash_merge_commit_message?: string;
  allow_merge_commit?: boolean;
  allow_rebase_merge?: boolean;
  allow_squash_merge?: boolean;
}

export function checkSquashSubsumption(s: RepoMergeSettings): {
  ok: boolean;
  violations: string[];
  unreadable?: boolean;
} {
  // Without admin, GitHub returns null for all these fields (CI's `GITHUB_TOKEN`): report
  // unreadable, never a violation or a pass.
  const seen =
    typeof s.allow_merge_commit === 'boolean' &&
    typeof s.allow_rebase_merge === 'boolean' &&
    s.squash_merge_commit_title != null &&
    s.squash_merge_commit_message != null;
  const unreadable = !seen;
  const violations: string[] = [];
  if (seen && s.squash_merge_commit_title !== 'PR_TITLE') {
    violations.push(
      `squash_merge_commit_title is '${s.squash_merge_commit_title}', expected 'PR_TITLE'. ` +
        `Under COMMIT_OR_PR_TITLE a single-commit PR squashes under that COMMIT's subject, ` +
        `so a mislabelled commit reaches release-please without passing through the PR title.`,
    );
  }
  if (seen && s.squash_merge_commit_message !== 'BLANK') {
    violations.push(
      `squash_merge_commit_message is '${s.squash_merge_commit_message}', expected 'BLANK'. ` +
        `COMMIT_MESSAGES concatenates every branch commit message into the squash body, ` +
        `which release-please also parses (BREAKING CHANGE / footers).`,
    );
  }
  if (seen && (s.allow_merge_commit === true || s.allow_rebase_merge === true)) {
    violations.push(
      `allow_merge_commit=${s.allow_merge_commit} allow_rebase_merge=${s.allow_rebase_merge}: ` +
        `a non-squash merge lands each branch commit on main under its OWN subject, ` +
        `which this title-only check never sees.`,
    );
  }
  return { ok: violations.length === 0, violations, unreadable };
}

export function formatSubsumptionFailure(violations: readonly string[]): string {
  return [
    `The squash-only premise that lets ONE title check stand in for the deleted`,
    `per-commit check no longer holds:`,
    ``,
    ...violations.map((v) => `  - ${v}`),
    ``,
    `Either restore the settings, or re-introduce a per-commit prefix/scope check`,
    `(git log origin/main..HEAD, each commit's subject against its own`,
    `git show --name-only) alongside this one. See the header of`,
    `scripts/check-pr-title-prefix-scope.ts.`,
  ].join('\n');
}

export function parseFileList(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.replace(/\r$/, '').trim())
    .filter((l) => l.length > 0);
}

/** `core.quotePath=false`: a C-quoted non-ASCII path would fail the `src/` prefix test. */
function gitDiffFiles(): string[] {
  const out = execFileSync(
    'git',
    ['-c', 'core.quotePath=false', 'diff', '--name-only', 'origin/main...HEAD'],
    { encoding: 'utf8' },
  );
  return parseFileList(out);
}

function argValue(argv: readonly string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  if (i >= 0 && i + 1 < argv.length) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : undefined;
}

export function main(argv: readonly string[]): number {
  const settingsPath = argValue(argv, '--check-settings');
  if (settingsPath !== undefined) {
    let settings: RepoMergeSettings;
    try {
      settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as RepoMergeSettings;
    } catch (err) {
      // Exit 2, not 1: the audit could not run, which is not a settings violation.
      process.stderr.write(
        `::error::cannot read the repository settings file: ${(err as Error).message}\n`,
      );
      return 2;
    }
    const r = checkSquashSubsumption(settings);
    if (r.unreadable) {
      process.stdout.write(
        '::warning::squash-subsumption NOT VERIFIED: this token cannot read the ' +
          'repository merge settings (GitHub returns ALL of them only to an admin ' +
          'token), so this step checked nothing. It is a reminder, not enforcement. ' +
          'The audit runs for real in `/verify-pr`.\n',
      );
    }
    if (!r.ok) {
      process.stderr.write(`::error::${formatSubsumptionFailure(r.violations)}\n`);
      return 1;
    }
    process.stdout.write(
      r.unreadable
        ? 'squash-subsumption: NOT VERIFIED. This token cannot read the merge ' +
          'settings (GitHub returns them only to an admin token), so NOTHING ' +
          'about the premise was checked here. The audit that does check it runs ' +
          'in `/verify-pr`, with a token that can see them.\n'
        : 'squash-subsumption premise holds (PR_TITLE / BLANK / squash-only).\n',
    );
    return 0;
  }

  const title = argValue(argv, '--title') ?? process.env.PR_TITLE ?? '';

  let files: string[];
  if (argv.includes('--git-diff')) {
    files = gitDiffFiles();
  } else {
    const from = argValue(argv, '--files-from');
    // Never default to stdin: a bare run would hang. `isTTY` is no guard since CI has no TTY;
    // stdin is `--files-from -`.
    if (from === undefined) {
      process.stderr.write(
        'usage: check-pr-title-prefix-scope.ts --title "<title>" ' +
          '(--files-from <path> | --files-from - | --git-diff)\n' +
          '       check-pr-title-prefix-scope.ts --check-settings <repo-settings.json>\n',
      );
      return 2;
    }
    files = parseFileList(from === '-' ? readFileSync(0, 'utf8') : readFileSync(from, 'utf8'));
  }

  // Print paths here, folded, not via `cat` in the workflow: JSON-decoded fork paths can carry CR
  // and forge workflow commands.
  process.stdout.write(`Changed files (${files.length}):\n`);
  for (const f of files) process.stdout.write(`  [${foldAnnotationText(f)}]\n`);

  const v = checkPrTitlePrefixScope(title, files);
  if (v.ok) {
    process.stdout.write(
      `PR title prefix check passed (${v.reason}; ` +
        `prefix=${v.prefix ?? 'none'}, ${v.files.length} changed file(s)).\n`,
    );
    return 0;
  }
  process.stderr.write(`::error::${formatFailure(v)}\n`);
  return 1;
}

/**
 * Compare realpaths, not `file://` + `argv[1]`: symlinks and percent-encoding make that miss and
 * the script exit 0 doing nothing.
 */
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
