/**
 * Scans whole files, not added lines. Build non-English probes from code points so this file needs
 * no allow-list entry.
 */

import { foldAnnotationText } from './annotation-text.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * Entries match exactly, never by prefix or glob; an unreadable list scans everything. Comments in
 * the list must not reproduce the characters.
 */
export const ALLOWLIST_PATH = join(SCRIPT_DIR, 'non-english-allowlist.txt');

/** Must stay identical to the class in `scripts/check-gh-body-english.ts`. */
export const NON_ENGLISH_RE =
  /[\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/u;

export const MAX_REPORT = 20;

const SKIP_EXTENSIONS: readonly string[] = [
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.ico',
  '.webp',
  '.pdf',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.otf',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.7z',
  '.xz',
  '.mp3',
  '.mp4',
  '.wav',
  '.ogg',
  '.webm',
  '.mov',
  '.lock',
];

/** Whole-path matches, not basenames: only root-level lockfiles are skipped. */
const SKIP_PATHS: readonly string[] = [
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'Cargo.lock',
  'go.sum',
];

export interface Offender {
  line: number;
  text: string;
}

export interface FileOffender extends Offender {
  file: string;
}

/** Strip only whole-line comments: cutting at a mid-line `#` would truncate a path to a prefix. */
export function parseAllowlist(text: string): string[] {
  return text
    .split('\n')
    .filter((l) => !/^[ \t]*#/.test(l))
    .map((l) => l.replace(/[ \t]+$/, ''))
    .filter((l) => l !== '');
}

export function isAllowlisted(file: string, allowed: readonly string[]): boolean {
  return allowed.includes(file);
}

export function hasSkippedExtension(file: string): boolean {
  if (SKIP_PATHS.includes(file)) return true;
  return SKIP_EXTENSIONS.some((ext) => file.endsWith(ext));
}

export function shouldScan(file: string, allowed: readonly string[]): boolean {
  if (isAllowlisted(file, allowed)) return false;
  if (hasSkippedExtension(file)) return false;
  return true;
}

export function findNonEnglishLines(content: string): Offender[] {
  const out: Offender[] = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i] ?? '';
    if (NON_ENGLISH_RE.test(text)) {
      // Untrusted text, display-only: fold here for every emitter. Strip the trailing CR first, or
      // folding leaves a trailing space.
      out.push({ line: i + 1, text: foldAnnotationText(text.replace(/\r$/, '')) });
    }
  }
  return out;
}

export function scanChangedFiles(
  files: readonly string[],
  allowed: readonly string[],
  readFile: (file: string) => string | null,
): FileOffender[] {
  const offenders: FileOffender[] = [];
  for (const file of files) {
    if (!shouldScan(file, allowed)) continue;
    const content = readFile(file);
    if (content === null) {
      throw new Error(
        `cannot read ${foldAnnotationText(file)} at the PR head. It is in scope, so refusing rather than ` +
          `reporting a clean scan that never read it.`,
      );
    }
    for (const hit of findNonEnglishLines(content)) {
      offenders.push({ file, ...hit });
      if (offenders.length >= MAX_REPORT) return offenders;
    }
  }
  return offenders;
}

export function findStaleAllowlistEntries(
  allowed: readonly string[],
  fileExists: (file: string) => boolean,
): string[] {
  return allowed.filter((entry) => !fileExists(entry));
}

export function selfProbe(): string[] {
  const failures: string[] = [];
  const cp = (...codes: number[]) => String.fromCodePoint(...codes);

  const mustMatch: Array<[string, string]> = [
    ['hiragana U+3042', cp(0x3042)],
    ['katakana U+30B9', cp(0x30b9)],
    ['kanji U+4FDD', cp(0x4fdd)],
    ['hangul U+C548', cp(0xc548)],
    ['CJK punctuation U+300C', cp(0x300c, 0x300d)],
    ['range floor U+3000', cp(0x3000)],
    ['range ceiling U+D7AF', cp(0xd7af)],
  ];
  for (const [label, sample] of mustMatch) {
    if (findNonEnglishLines(`prefix ${sample} suffix`).length !== 1) {
      failures.push(`detector did not flag ${label}`);
    }
  }

  const mustNotMatch: Array<[string, string]> = [
    ['plain ASCII', 'const foo = 1; // a comment'],
    ['em-dash', 'Em-dash here - and here — done'],
    ['curly quotes', '“smart quotes” and ‘curly apostrophes’'],
    ['box drawing', '┌──┐ │ x │ └──┘'],
    ['arrows', 'entry → exit ⇒ done'],
    ['accented latin', 'naïve café résumé'],
    ['emoji', 'ship it \u{1f680}'],
  ];
  for (const [label, sample] of mustNotMatch) {
    if (findNonEnglishLines(sample).length !== 0) {
      failures.push(`detector wrongly flagged ${label}`);
    }
  }

  if (shouldScan('docs/x.png', [])) failures.push('skip list did not skip docs/x.png');
  if (shouldScan('pnpm-lock.yaml', [])) failures.push('skip list did not skip pnpm-lock.yaml');
  if (!shouldScan('src/foo.ts', [])) failures.push('skip list wrongly skipped src/foo.ts');
  if (shouldScan('a/b.ts', ['a/b.ts']) !== false) {
    failures.push('allow-list did not exempt a listed path');
  }
  if (shouldScan('a/b.ts.bak', ['a/b.ts']) !== true) {
    failures.push('allow-list matched a path merely PREFIXED by a listed one');
  }

  return failures;
}

function git(args: string[]): string {
  // Without `core.quotePath=false`, git C-quotes non-ASCII paths, which then fail to resolve in
  // `git show`.
  return execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
}

function gitOrNull(args: string[]): string | null {
  try {
    return git(args);
  } catch {
    return null;
  }
}

export interface DiffScope {
  baseSha: string;
  headSha: string;
  mergeBase: string;
  allChanged: string[];
  scannable: string[];
}

export function resolveDiffScope(baseSha: string, headSha: string): DiffScope {
  if (!baseSha || !headSha) {
    throw new Error(
      'BASE_SHA / HEAD_SHA are empty. They come from github.event.pull_request.{base,head}.sha; ' +
        'without them this check would scan nothing and report a vacuous green.',
    );
  }
  const mergeBase = gitOrNull(['merge-base', baseSha, headSha])?.trim();
  if (!mergeBase) {
    throw new Error(
      `git merge-base ${baseSha} ${headSha} failed. The checkout needs fetch-depth: 0 so both ` +
        'sides of the PR are present.',
    );
  }
  const split = (out: string | null) =>
    (out ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '');

  return {
    baseSha,
    headSha,
    mergeBase,
    allChanged: split(gitOrNull(['diff', '--name-only', mergeBase, headSha])),
    // AMR, not AM: a rename can bring in an offending file without any added line.
    scannable: split(gitOrNull(['diff', '--name-only', '--diff-filter=AMR', mergeBase, headSha])),
  };
}

function readAtHead(headSha: string, file: string): string | null {
  // A submodule gitlink (mode 160000) has no text, and `git show` fails on it.
  const mode = gitOrNull(['ls-tree', headSha, '--', file])?.trim().split(/\s+/)[0];
  if (mode === '160000') return '';
  const out = gitOrNull(['show', `${headSha}:${file}`]);
  return out === null ? null : out;
}

/**
 * File content and paths are fork-controlled: fold them so a raw CR cannot inject an Actions
 * workflow command.
 */
export function formatAnnotation(o: FileOffender): string {
  return (
    `::error file=${foldAnnotationText(o.file)},line=${o.line}::non-English writing-system characters: ` +
    foldAnnotationText(o.text)
  );
}

/**
 * Keep the `- ` marker: the runner trim-starts lines, so a file named `::error ...` would
 * otherwise forge a workflow command.
 */
export function formatFoundRow(o: FileOffender): string {
  return `  - ${foldAnnotationText(o.file)}:${o.line}: ${foldAnnotationText(o.text)}`;
}

export function main(env: NodeJS.ProcessEnv = process.env): number {
  const probeFailures = selfProbe();
  if (probeFailures.length > 0) {
    console.error('::error::the non-English detector failed its own self-probe:');
    for (const f of probeFailures) console.error(`  - ${f}`);
    return 1;
  }

  let scope: DiffScope;
  try {
    scope = resolveDiffScope(env['BASE_SHA'] ?? '', env['HEAD_SHA'] ?? '');
  } catch (err) {
    console.error(`::error::${(err as Error).message}`);
    return 1;
  }

  // An empty unfiltered list means wrong refs; the filtered list may be empty (delete-only PR).
  if (scope.allChanged.length === 0) {
    console.error(
      `::error::resolved 0 changed files for ${scope.mergeBase}..${scope.headSha}. A PR always ` +
        'changes at least one file, so the refs are wrong and this check scanned nothing.',
    );
    return 1;
  }

  let allowed: string[] = [];
  if (existsSync(ALLOWLIST_PATH)) {
    allowed = parseAllowlist(readFileSync(ALLOWLIST_PATH, 'utf8'));
    const stale = findStaleAllowlistEntries(allowed, (f) => existsSync(f));
    if (stale.length > 0) {
      console.error(
        '::error::non-english-allowlist.txt names paths that no longer exist. An allow-list entry ' +
          'is a permanent hole in the English-only rule for that path; drop the entry when the ' +
          'file goes.',
      );
      for (const entry of stale) console.error(`  - ${foldAnnotationText(entry)}`);
      return 1;
    }
  } else {
    console.log(`No allow-list at ${ALLOWLIST_PATH} -- scanning every changed file.`);
  }

  let offenders: FileOffender[];
  try {
    offenders = scanChangedFiles(scope.scannable, allowed, (f) => readAtHead(scope.headSha, f));
  } catch (err) {
    console.error(`::error::${(err as Error).message}`);
    return 1;
  }

  console.log(
    `Scanned ${scope.scannable.length} changed file(s) at ${scope.headSha.slice(0, 12)} ` +
      `(${allowed.length} allow-listed path(s)).`,
  );

  if (offenders.length === 0) return 0;

  for (const o of offenders) {
    console.error(
      formatAnnotation(o),
    );
  }

  console.error('');
  console.error('This PR contains non-English writing-system characters');
  console.error('(hiragana / katakana / kanji / Chinese / hangul / CJK punctuation).');
  console.error('');
  console.error('This is an OSS repo. Every committed artifact must be English-only');
  console.error('per the workflow rule: source code, shell scripts, config files,');
  console.error('docs, comments, commit messages, PR titles/bodies. Conversation in');
  console.error('chat may be in any language -- this rule applies to the repository.');
  console.error('');
  console.error('Found:');
  for (const o of offenders) console.error(formatFoundRow(o));
  if (offenders.length >= MAX_REPORT) {
    console.error(`  ... reporting stopped at ${MAX_REPORT} lines.`);
  }
  console.error('');
  console.error('Fix:');
  console.error('  - Translate the offending text to English.');
  console.error('  - For docstrings / comments: rewrite in English.');
  console.error('  - For a verbatim session quote (the PR #521 trap): rewrite it as a');
  console.error('    project-level contract statement, not as a quote.');
  console.error('  - Only if the characters ARE the subject under test, add the exact');
  console.error(`    path to ${ALLOWLIST_PATH} -- and DESCRIBE the content there,`);
  console.error('    never reproduce it (the list is not on its own list).');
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
  process.exitCode = main();
}
