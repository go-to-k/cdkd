import { describe, it, expect, vi } from 'vite-plus/test';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// Each case spawns Node, so the 5 s default times out on loaded CI; this bound only stops hangs.
vi.setConfig({ testTimeout: 60_000 });

import {
  ALLOWLIST_PATH,
  MAX_INVISIBLE_PER_FILE,
  MAX_REPORT,
  findHiddenLines,
  findNonEnglishLines,
  findStaleAllowlistEntries,
  hasSkippedExtension,
  isAllowlisted,
  parseAllowlist,
  scanChangedFiles,
  scanFilesForHidden,
  selfProbe,
  shouldScan,
  shouldScanForHidden,
} from '../../../scripts/check-pr-non-english-text.js';

/**
 * Build blocked-class characters from code points so this file needs no allow-list entry; allowed
 * ones such as em-dashes stay literal.
 */

const cp = (...codes: number[]) => String.fromCodePoint(...codes);

const HIRAGANA = cp(0x3053, 0x3093, 0x306b, 0x3061, 0x306f);
const KATAKANA = cp(0x30b9, 0x30b1, 0x30b8, 0x30e5);
const KANJI = cp(0x4fdd, 0x8a3c);
const HANGUL = cp(0xc548, 0xb155);
const CJK_PUNCT = `${cp(0x300c)}label${cp(0x300d)}`;

describe('findNonEnglishLines -- the Unicode class, character for character', () => {
  it.each([
    ['hiragana (U+3040-U+309F)', HIRAGANA],
    ['katakana (U+30A0-U+30FF)', KATAKANA],
    ['CJK ideographs (U+4E00-U+9FFF)', KANJI],
    ['hangul (U+AC00-U+D7AF)', HANGUL],
    ['CJK punctuation (U+3000-U+303F)', CJK_PUNCT],
  ])('flags %s', (_label, sample) => {
    expect(findNonEnglishLines(`// ${sample}\n`)).toHaveLength(1);
  });

  it.each([
    ['U+2FFF, just below CJK punctuation', 0x2fff, false],
    ['U+3000, CJK punctuation floor', 0x3000, true],
    ['U+303F, CJK punctuation ceiling', 0x303f, true],
    ['U+3040, hiragana floor', 0x3040, true],
    ['U+309F, hiragana ceiling', 0x309f, true],
    ['U+30A0, katakana floor', 0x30a0, true],
    ['U+30FF, katakana ceiling', 0x30ff, true],
    ['U+3100, above katakana', 0x3100, false],
    ['U+4DFF, just below CJK ideographs', 0x4dff, false],
    ['U+4E00, CJK ideograph floor', 0x4e00, true],
    ['U+9FFF, CJK ideograph ceiling', 0x9fff, true],
    ['U+A000, just above CJK ideographs', 0xa000, false],
    ['U+ABFF, just below hangul', 0xabff, false],
    ['U+AC00, hangul floor', 0xac00, true],
    ['U+D7AF, hangul ceiling', 0xd7af, true],
    ['U+D7B0, just above hangul', 0xd7b0, false],
  ])('boundary: %s', (_label, code, flagged) => {
    expect(findNonEnglishLines(cp(code as number)).length > 0).toBe(flagged);
  });

  it('passes em-dashes, curly quotes, box drawing and arrows', () => {
    const doc = [
      'Em-dash here - and here — followed by “smart quotes” and ‘curly’.',
      '┌───┐',
      '│ 1. Layer (src/cli/) │ → entry ⇒ done',
      '└───┘',
      'naïve café résumé',
    ].join('\n');
    expect(findNonEnglishLines(doc)).toEqual([]);
  });

  it('reports 1-based line numbers and strips a trailing CR', () => {
    const content = `line one\r\n// ${HIRAGANA}\r\nline three\r\n`;
    expect(findNonEnglishLines(content)).toEqual([{ line: 2, text: `// ${HIRAGANA}` }]);
  });
});

describe('findHiddenLines', () => {
  it.each([
    ['one variation selector', cp(0xfe00)],
    ['the last non-emoji variation selector', cp(0xfe0d)],
    ['a run of text and emoji selectors', cp(0xfe0e, 0xfe0f)],
    ['one supplementary variation selector', cp(0xe0100)],
    ['the supplementary ceiling', cp(0xe01ef)],
    ['one tag character', cp(0xe0041)],
    ['a Hangul filler used as an identifier', cp(0x3164)],
    ['a halfwidth Hangul filler', cp(0xffa0)],
    ['a zero-width run', cp(0x200b, 0x200c)],
    ['a run of emoji selectors', cp(0xfe0f, 0xfe0f)],
    ['an emoji join extended by one more', cp(0xfe0f, 0x200d, 0xfe0f)],
    ['a joiner that forks an identifier', `isOk${cp(0x200d)}`],
    ['a selector that forks an identifier', `isOk${cp(0xfe0f)}`],
    ['a musical format-control run', cp(0x1d173, 0x1d174)],
    ['a shorthand format-control run', cp(0x1bca0, 0x1bca1)],
    ['a run of special spaces', cp(0xa0, 0x2003)],
    ['a braille-blank run', cp(0x2800, 0xa0)],
    ['a C0 control run in ASCII text', cp(0x01, 0x02)],
    ['a blank-notehead run', cp(0x1d159, 0x1d159)],
    ['a joiner after an escaped identifier', `\\u{61}${cp(0x200d)}`],
    ['a C1 control run', cp(0x80, 0x81)],
    ['a line-separator run', cp(0x2028, 0x2029)],
    ['a private-use run', cp(0xe000, 0xe001)],
    ['a supplementary private-use run', cp(0xf0000, 0x10fffd)],
  ])('flags %s', (_label, sample) => {
    expect(findHiddenLines(`ok\nconst a = '${sample}';`)).toMatchObject([{ line: 2 }]);
  });

  it.each([
    ['an emoji with a selector', cp(0x26a0, 0xfe0f)],
    ['a symbol with a text selector', cp(0x2764, 0xfe0e)],
    ['a joined emoji with a selector', cp(0x2764, 0xfe0f, 0x200d, 0x1f525)],
    ['a joined emoji with a skin tone', cp(0x1f469, 0x1f3fd, 0x200d, 0x1f4bb)],
    ['a keycap', `1${cp(0xfe0f, 0x20e3)}`],
    ['a lone no-break space', `10${cp(0xa0)}MB`],
    ['a lone BOM', cp(0xfeff)],
    ['a lone bidi override', cp(0x202e)],
    ['ordinary typography', 'naïve — “quoted” → done'],
  ])('passes %s', (_label, sample) => {
    expect(findHiddenLines(`const a = '${sample}';`)).toEqual([]);
  });

  it('finds a payload that follows a legitimate emoji join on the same line', () => {
    const line = `${cp(0x2764, 0xfe0f, 0x200d, 0x1f525)} ${cp(0x200b, 0x200b)}`;
    expect(findHiddenLines(line)[0]?.text).toContain('U+200B');
  });

  it.each([
    ['spaces', (bit: string) => `${bit} `, cp(0x200b), cp(0x200c)],
    ['newlines', (bit: string) => `${bit}\n`, cp(0x200b), cp(0x200c)],
    ['symbols', (bit: string) => `+${bit}`, cp(0xfe0f), ''],
  ])('flags a payload whose bits are separated by %s', (_label, wrap, one, zero) => {
    const bits = [...'eval(1)'].map((c) => c.charCodeAt(0).toString(2).padStart(8, '0')).join('');
    const payload = [...bits].map((b) => wrap(b === '1' ? one : zero)).join('');
    expect(findHiddenLines(payload)).toHaveLength(1);
  });

  it('survives a run too long for a greedy match', () => {
    expect(findHiddenLines(cp(0x200b).repeat(40_000_000))).toHaveLength(1);
  });

  it('allows scattered characters up to the cap and no further', () => {
    const scattered = (n: number) => `${cp(0x200b)} `.repeat(n);
    expect(findHiddenLines(scattered(MAX_INVISIBLE_PER_FILE))).toEqual([]);
    expect(findHiddenLines(scattered(MAX_INVISIBLE_PER_FILE + 1))).toHaveLength(1);
  });

  it('flags an invisible character in a file name, even of a skipped type', () => {
    for (const f of [`src/a${cp(0x3164)}.ts`, `docs/a${cp(0x200b)}.png`, `${cp(0xa0)}src/a.ts`]) {
      expect(scanFilesForHidden([f], () => 'clean')[0]?.text, f).toContain('file NAME');
    }
  });

  it('names the code point and never echoes the characters', () => {
    const [hit] = findHiddenLines(`x${cp(0xe0101, 0xe0102)}`);
    expect(hit?.text).toContain('U+E0101');
    expect(hit?.text).toMatch(/^[\x20-\x7e]+$/);
  });

  it('scans text formats the English-only check skips, but not binaries', () => {
    for (const f of ['pnpm-lock.yaml', 'a/deps.lock', 'docs/x.svg', 'src/a.ts']) {
      expect(shouldScanForHidden(f), f).toBe(true);
    }
    for (const f of ['docs/x.png', 'lambda/main.wasm']) {
      expect(shouldScanForHidden(f), f).toBe(false);
      expect(shouldScan(f, []), f).toBe(false);
    }
  });

  it('refuses an unreadable file', () => {
    expect(() => scanFilesForHidden(['gone.ts'], () => null)).toThrow(/cannot read gone\.ts/);
  });

  it('passes every tracked file, so no unrelated PR is blocked by existing content', () => {
    const root = join(import.meta.dirname, '../../..');
    // Mode 100*: a symlink or gitlink has no text of its own.
    const files = execFileSync('git', ['ls-files', '-s', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
      .split('\0')
      .filter((entry) => entry.startsWith('100'))
      .map((entry) => entry.slice(entry.indexOf('\t') + 1))
      .filter((file) => existsSync(join(root, file)));
    expect(files.length).toBeGreaterThan(1000);
    expect(scanFilesForHidden(files, (f) => readFileSync(join(root, f), 'utf8'))).toEqual([]);
  });
});

describe('the extension / lockfile skip list', () => {
  it.each([
    'docs/image.png',
    'assets/cdk-vs-cdkd.gif',
    'docs/_site/logo.svg',
    'assets/x.jpeg',
    'a/b.webp',
    'a/b.pdf',
    'fonts/x.woff2',
    'fonts/x.otf',
    'a/b.tar.gz',
    'a/b.7z',
    'media/x.mp4',
    'media/x.mov',
    'some/dir/deps.lock',
    'pnpm-lock.yaml',
    'package-lock.json',
    'yarn.lock',
    'Cargo.lock',
    'go.sum',
  ])('skips %s', (path) => {
    expect(hasSkippedExtension(path)).toBe(true);
  });

  it.each(['src/foo.ts', 'README.md', 'docs/cli-reference.md', '.markgate.yml', 'Makefile'])(
    'scans %s',
    (path) => {
      expect(hasSkippedExtension(path)).toBe(false);
    },
  );

  it('matches the four lockfile names on the whole path, not the basename', () => {
    expect(hasSkippedExtension('sub/pnpm-lock.yaml')).toBe(false);
    expect(hasSkippedExtension('vendor/go.sum')).toBe(false);
  });

  it('is case-sensitive, as the hook was', () => {
    expect(hasSkippedExtension('docs/IMAGE.PNG')).toBe(false);
  });
});

describe('the sidecar allow-list', () => {
  it('ignores whole-line comments, blank lines and trailing whitespace', () => {
    const list = ['# a comment', '   # indented comment', '', '  ', 'a/b.ts   ', 'c/d.ts'].join(
      '\n',
    );
    expect(parseAllowlist(list)).toEqual(['a/b.ts', 'c/d.ts']);
  });

  it('does not truncate a path containing a #', () => {
    expect(parseAllowlist('tests/fixtures/issue#42/x.ts\n')).toEqual([
      'tests/fixtures/issue#42/x.ts',
    ]);
  });

  it('exempts a listed path exactly', () => {
    const allowed = [
      '.claude/hooks/gh-body-english-gate.test.sh',
      'tests/unit/utils/docker-cmd.test.ts',
    ];
    expect(isAllowlisted('.claude/hooks/gh-body-english-gate.test.sh', allowed)).toBe(true);
    expect(isAllowlisted('tests/unit/utils/docker-cmd.test.ts', allowed)).toBe(true);
  });

  it('still blocks a non-listed SIBLING in the same directory', () => {
    const allowed = ['.claude/hooks/gh-body-english-gate.test.sh'];
    expect(shouldScan('.claude/hooks/some-other-gate.test.sh', allowed)).toBe(true);
  });

  it('matches EXACTLY -- never a prefix, never a glob', () => {
    const allowed = ['.claude/hooks/gh-body-english-gate.test.sh'];
    expect(shouldScan('.claude/hooks/gh-body-english-gate.test.sh.bak', allowed)).toBe(true);
    expect(shouldScan('.claude/hooks/', allowed)).toBe(true);
    expect(shouldScan('x/.claude/hooks/gh-body-english-gate.test.sh', allowed)).toBe(true);
  });

  it('does not exempt itself', () => {
    const allowed = parseAllowlist(readFileSync(ALLOWLIST_PATH, 'utf8'));
    expect(allowed).not.toContain('scripts/non-english-allowlist.txt');
    expect(shouldScan('scripts/non-english-allowlist.txt', allowed)).toBe(true);
  });

  it('reports an entry whose path no longer exists', () => {
    const exists = (f: string) => f === 'a/lives.ts';
    expect(findStaleAllowlistEntries(['a/lives.ts', 'b/gone.ts'], exists)).toEqual(['b/gone.ts']);
    expect(findStaleAllowlistEntries(['a/lives.ts'], exists)).toEqual([]);
  });
});

describe('the shipped allow-list and the check\'s own sources', () => {
  const REPO_ROOT = join(import.meta.dirname, '../../..');

  it('every shipped entry still exists', () => {
    const allowed = parseAllowlist(readFileSync(ALLOWLIST_PATH, 'utf8'));
    expect(allowed.length).toBeGreaterThan(0);
    const stale = findStaleAllowlistEntries(allowed, (f) => existsSync(join(REPO_ROOT, f)));
    expect(stale).toEqual([]);
  });

  it.each([
    'scripts/check-pr-non-english-text.ts',
    'scripts/non-english-allowlist.txt',
    'tests/unit/scripts/pr-non-english-text.test.ts',
    'scripts/check-gh-body-english.ts',
    'scripts/gh-subject.ts',
    'tests/unit/scripts/gh-body-english.test.ts',
    'tests/unit/scripts/non-english-class-sync.test.ts',
  ])('%s carries no character in the blocked class', (rel) => {
    const path = join(REPO_ROOT, rel);
    expect(existsSync(path)).toBe(true);
    expect(findNonEnglishLines(readFileSync(path, 'utf8'))).toEqual([]);
  });
});

describe('scanChangedFiles', () => {
  it('reads WHOLE file content, not only added lines', () => {
    const content = ['line one', `// ${KANJI}`, 'line three'].join('\n');
    const found = scanChangedFiles(['src/foo.ts'], [], () => content);
    expect(found).toEqual([{ file: 'src/foo.ts', line: 2, text: `// ${KANJI}` }]);
  });

  it('REFUSES a file it was told to scan and could not read, rather than skipping it', () => {
    expect(() => scanChangedFiles(['gone.ts'], [], () => null)).toThrow(/cannot read gone\.ts/);
  });

  it('still skips an out-of-scope or allow-listed file without reading it at all', () => {
    expect(scanChangedFiles(['docs/x.png'], [], () => null)).toEqual([]);
    expect(scanChangedFiles(['a/b.ts'], ['a/b.ts'], () => null)).toEqual([]);
  });

  it('stops collecting at MAX_REPORT', () => {
    const content = Array.from({ length: MAX_REPORT + 15 }, () => `// ${HIRAGANA}`).join('\n');
    expect(scanChangedFiles(['src/foo.ts'], [], () => content)).toHaveLength(MAX_REPORT);
  });

  it('never reads a skipped or allow-listed file', () => {
    const read: string[] = [];
    scanChangedFiles(['docs/x.png', 'a/b.ts', 'src/foo.ts'], ['a/b.ts'], (f) => {
      read.push(f);
      return 'ascii only';
    });
    expect(read).toEqual(['src/foo.ts']);
  });
});

describe('selfProbe', () => {
  it('passes against the shipped detector', () => {
    expect(selfProbe()).toEqual([]);
  });
});

const SCRIPT = join(import.meta.dirname, '../../../scripts/check-pr-non-english-text.ts');

interface Repo {
  dir: string;
  base: string;
  head: string;
}

function git(dir: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  });
}

/**
 * Seeds every allow-listed path: the stale-entry audit resolves them against cwd and would fail
 * the run.
 */
function makeRepo(files: Record<string, string>): Repo {
  const dir = mkdtempSync(join(tmpdir(), 'cdkd-noneng-'));
  git(dir, ['init', '-q', '-b', 'main']);
  const seed = (rel: string, body: string) => {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  };
  seed('README.md', '# project\nBaseline.\n');
  seed('src/foo.ts', 'export const foo = 1;\n');
  for (const entry of parseAllowlist(readFileSync(ALLOWLIST_PATH, 'utf8'))) {
    seed(entry, '// placeholder, ascii\n');
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'baseline']);
  const base = git(dir, ['rev-parse', 'HEAD']).trim();

  for (const [rel, body] of Object.entries(files)) seed(rel, body);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'wip']);
  const head = git(dir, ['rev-parse', 'HEAD']).trim();
  return { dir, base, head };
}

function runCheck(repo: Repo, overrides: Record<string, string> = {}) {
  try {
    const stdout = execFileSync('node', ['--experimental-strip-types', SCRIPT], {
      cwd: repo.dir,
      encoding: 'utf8',
      env: { ...process.env, BASE_SHA: repo.base, HEAD_SHA: repo.head, ...overrides },
    });
    return { status: 0, output: stdout };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? -1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

describe('end-to-end against a real repository', () => {
  const repos: Repo[] = [];
  const build = (files: Record<string, string>) => {
    const r = makeRepo(files);
    repos.push(r);
    return r;
  };
  const cleanup = () => {
    for (const r of repos) rmSync(r.dir, { recursive: true, force: true });
    repos.length = 0;
  };

  it('FAILS on a real violation and names the file and line', () => {
    const repo = build({ 'src/foo.ts': `export const foo = 1;\n// ${HIRAGANA}\n` });
    const { status, output } = runCheck(repo);
    cleanup();
    expect(status).toBe(1);
    expect(output).toContain('src/foo.ts');
    expect(output).toContain('line=2');
    expect(output).toContain('non-English writing-system characters');
  });

  it('passes on an ASCII-only change', () => {
    const repo = build({ 'src/foo.ts': 'export const foo = 1;\nexport const bar = 2;\n' });
    const { status, output } = runCheck(repo);
    cleanup();
    expect(status).toBe(0);
    expect(output).toContain('Scanned 1 changed file(s)');
  });

  it('passes an allow-listed path and blocks its non-listed sibling', () => {
    const listed = parseAllowlist(readFileSync(ALLOWLIST_PATH, 'utf8'))[0]!;
    const sibling = join(dirname(listed), 'not-listed.ts');

    const allowed = build({ [listed]: `const p = '${HIRAGANA}';\n` });
    const allowedRun = runCheck(allowed);

    const blocked = build({ [sibling]: `const p = '${HIRAGANA}';\n` });
    const blockedRun = runCheck(blocked);
    cleanup();

    expect(allowedRun.status).toBe(0);
    expect(blockedRun.status).toBe(1);
    expect(blockedRun.output).toContain(sibling);
  });

  it('FAILS on hidden characters, in an allow-listed path too', () => {
    const listed = parseAllowlist(readFileSync(ALLOWLIST_PATH, 'utf8'))[0]!;
    const payload = cp(0xe0101, 0xe0102, 0xe0103);
    const repo = build({ [listed]: `const a = 1;\nconst p = '${payload}';\n` });
    const { status, output } = runCheck(repo);
    cleanup();
    expect(status).toBe(1);
    expect(output).toContain(`file=${listed},line=2::hidden characters`);
    expect(output).toContain('U+E0101');
    expect(output).not.toContain(payload);
  });

  it('scans a symlink that became a regular file', () => {
    const repo = build({ 'src/foo.ts': 'export const foo = 2;\n' });
    const link = join(repo.dir, 'src/link.ts');
    symlinkSync('foo.ts', link);
    git(repo.dir, ['add', '-A']);
    git(repo.dir, ['commit', '-q', '-m', 'link']);
    const base = git(repo.dir, ['rev-parse', 'HEAD']).trim();
    rmSync(link);
    writeFileSync(link, `const a = '${cp(0xe0101)}';\n`);
    git(repo.dir, ['add', '-A']);
    git(repo.dir, ['commit', '-q', '-m', 'file']);
    const { status, output } = runCheck({
      ...repo,
      base,
      head: git(repo.dir, ['rev-parse', 'HEAD']).trim(),
    });
    cleanup();
    expect(status).toBe(1);
    expect(output).toContain('src/link.ts');
  });

  it('scans the file a PR names, not the one its trimmed name spells', () => {
    const name = `${cp(0xa0)}README.md`;
    const repo = build({ [name]: 'clean\n' });
    const { status, output } = runCheck(repo);
    cleanup();
    expect(status).toBe(1);
    expect(output).toContain('file NAME');
  });

  it('skips a binary asset carrying the characters', () => {
    const repo = build({ 'docs/image.svg': `<svg><title>${KATAKANA}</title></svg>\n` });
    const { status } = runCheck(repo);
    cleanup();
    expect(status).toBe(0);
  });

  it.each([
    ['an empty BASE_SHA', { BASE_SHA: '' }],
    ['an unknown HEAD_SHA', { HEAD_SHA: '0000000000000000000000000000000000000000' }],
  ])('fails CLOSED on %s', (_label, overrides) => {
    const repo = build({ 'src/foo.ts': 'export const foo = 1;\nexport const bar = 2;\n' });
    const { status, output } = runCheck(repo, overrides);
    cleanup();
    expect(status).toBe(1);
    expect(output).toContain('::error::');
  });

  it('fails when the resolved diff is empty', () => {
    const repo = build({ 'src/foo.ts': 'export const foo = 1;\nexport const bar = 2;\n' });
    const { status, output } = runCheck(repo, { BASE_SHA: repo.head });
    cleanup();
    expect(status).toBe(1);
    expect(output).toContain('resolved 0 changed files');
  });
});
