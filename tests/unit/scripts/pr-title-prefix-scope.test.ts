import { join } from 'node:path';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi } from 'vite-plus/test';

// Each case spawns Node, so the 5 s default times out on loaded CI; this bound only stops hangs.
vi.setConfig({ testTimeout: 60_000 });

import {
  checkPrTitlePrefixScope,
  checkSquashSubsumption,
  formatFailure,
  formatSubsumptionFailure,
  hasChangelogEntry,
  hasSrcFile,
  MAX_LISTED_FILES,
  parseConventionalPrefix,
  parseFileList,
  RELEASE_TRIGGERING_PREFIXES,
  suggestPrefix,
} from '../../../scripts/check-pr-title-prefix-scope.js';

const CLAUDE_ONLY = ['.claude/hooks/foo.sh', '.claude/rules/hooks.md'];

describe('parseConventionalPrefix — the `type(scope)?!?: ` grammar', () => {
  it.each([
    ['plain type', 'feat: add a flag', 'feat'],
    ['with scope', 'feat(cli): add a flag', 'feat'],
    ['breaking marker', 'feat!: rename API', 'feat'],
    ['scope + breaking', 'feat(cli)!: rename --flag', 'feat'],
    ['fix with scope', 'fix(hooks): make markgate gate hooks cwd-aware (#559)', 'fix'],
    ['multi-word scope', 'chore(review-pr): update bias bucket', 'chore'],
    ['revert', 'revert: feat(review-pr): add bucket entry', 'revert'],
  ])('reads the type from a %s title', (_label, title, want) => {
    expect(parseConventionalPrefix(title)).toBe(want);
  });

  it.each([
    ['no colon at all', 'Bump dependencies and clean up'],
    ['plain prose', 'just a plain message'],
    ['no space after the colon', 'fix:no space here'],
    ['uppercase type', 'Fix: handle null case'],
    ['type with a digit', 'feat2: add a flag'],
    ['type with a dash', 'hot-fix: patch it'],
    ['prefix not at the start', 'WIP feat: add a flag'],
    ['unterminated scope', 'feat(cli: add a flag'],
    ['empty title', ''],
  ])('returns null for %s', (_label, title) => {
    expect(parseConventionalPrefix(title)).toBeNull();
  });

  it('reads only the FIRST line, so a pasted body cannot supply the prefix', () => {
    expect(parseConventionalPrefix('chore: tooling\n\nfeat: not the subject')).toBe('chore');
  });
});

describe('checkPrTitlePrefixScope — BLOCKS a release-triggering title with no src/**', () => {
  it('replays PR #562: fix(hooks) over a .claude/** diff', () => {
    const v = checkPrTitlePrefixScope(
      'fix(hooks): make markgate gate hooks cwd-aware (#559)',
      CLAUDE_ONLY,
    );
    expect(v.ok).toBe(false);
    expect(v.reason).toBe('no-src');
    expect(v.prefix).toBe('fix');
    expect(v.suggestedPrefix).toBe('chore');
  });

  it('replays PR #346: feat(review-pr) over a .claude/skills/** diff', () => {
    const v = checkPrTitlePrefixScope(
      'feat(review-pr): add **/*.md to pure-docs down-bias bucket',
      ['.claude/skills/review-pr/SKILL.md'],
    );
    expect(v.ok).toBe(false);
    expect(v.suggestedPrefix).toBe('chore');
  });

  it.each([
    ['feat over docs only', 'feat: document new pattern', ['docs/cli-reference.md'], 'docs'],
    ['fix over docs only', 'fix: docs typo', ['docs/troubleshooting.md'], 'docs'],
    ['feat over tests only', 'feat: cover the case', ['tests/unit/foo.test.ts'], 'test'],
    ['fix over .claude only', 'fix(hook): pattern bug', ['.claude/hooks/foo.sh'], 'chore'],
    [
      'feat over package.json only',
      'feat: add dep',
      ['package.json'],
      'chore(deps)',
    ],
    [
      'feat over package.json + lockfile',
      'feat: add dep',
      ['package.json', 'pnpm-lock.yaml'],
      'chore(deps)',
    ],
    [
      'feat(scope) over a mixed non-src diff',
      'feat(review-pr): bump tier',
      ['.claude/skills/review-pr/SKILL.md', 'docs/cli-reference.md'],
      'chore',
    ],
    [
      'breaking feat! over .claude only',
      'feat!: rename skill',
      ['.claude/skills/review-pr/SKILL.md'],
      'chore',
    ],
    [
      'breaking fix! over .claude only',
      'fix!: remove deprecated hook',
      ['.claude/hooks/foo.sh'],
      'chore',
    ],
    [
      'feat over build / CI files only',
      'feat: speed up the build',
      ['.github/workflows/ci.yml', 'vite.config.ts'],
      'chore',
    ],
    [
      'fix over the changelog only',
      'fix: correct a changelog entry',
      ['docs/changelog-cdkd.md'],
      'docs',
    ],
  ])('blocks %s', (_label, title, files, wantSuggestion) => {
    const v = checkPrTitlePrefixScope(title, files);
    expect(v.ok).toBe(false);
    expect(v.reason).toBe('no-src');
    expect(v.suggestedPrefix).toBe(wantSuggestion);
  });
});

describe('checkPrTitlePrefixScope — ALLOWS feat:/fix: backed by src/**', () => {
  it.each([
    ['feat with src only', 'feat: add new flag', ['src/cli/options.ts']],
    ['feat(scope) with src only', 'feat(cli): add new flag', ['src/cli/options.ts']],
    ['fix with src only', 'fix: handle null case', ['src/utils/foo.ts']],
    [
      'feat with src + tests + docs (src dominant)',
      'feat: add new flag',
      ['src/cli/options.ts', 'tests/unit/foo.test.ts', 'docs/cli-reference.md'],
    ],
    ['breaking feat! with src', 'feat!: rename API', ['src/index.ts']],
    ['breaking feat(scope)! with src', 'feat(cli)!: rename --flag', ['src/cli/options.ts']],
    [
      'fix over a mixed src + .claude diff',
      'fix(deploy): fix bug in deploy',
      ['src/cli/commands/deploy.ts', '.claude/hooks/foo.sh'],
    ],
    [
      'feat with a new provider',
      'feat(provider): add SES provider',
      ['src/provisioning/providers/ses.ts'],
    ],
    [
      'src file buried at the end of a long non-src diff',
      'fix(state): correct the v9 migration',
      ['docs/a.md', 'docs/b.md', '.claude/hooks/c.sh', 'tests/unit/d.test.ts', 'src/types/state.ts'],
    ],
  ])('allows %s', (_label, title, files) => {
    const v = checkPrTitlePrefixScope(title, files);
    expect(v.ok).toBe(true);
    expect(v.reason).toBe('src-present');
    expect(v.suggestedPrefix).toBeUndefined();
  });
});

describe('checkPrTitlePrefixScope — ALLOWS feat:/fix: carrying a changelog fragment', () => {
  it.each([
    [
      'a cdk-local bump that changes what the shipped binary does (#3545)',
      'fix(local): contain aws:asset:path under start-alb and start-cloudfront',
      [
        'changelog.d/entries/2026-09-23-3534-front-door-containment.md',
        'package.json',
        'pnpm-lock.yaml',
        'docs/local-emulation.md',
      ],
    ],
    [
      'the same shape a second time (#3553)',
      'fix(local): announce source.executable under start-service and start-alb',
      [
        'changelog.d/entries/2026-09-23-3540-executable-warning-everywhere.md',
        'package.json',
        'pnpm-lock.yaml',
      ],
    ],
    [
      'a fragment alone, with nothing else in the diff',
      'fix: correct a user-visible message',
      ['changelog.d/entries/2026-09-23-3553-x.md'],
    ],
  ])('allows %s', (_label, title, files) => {
    const v = checkPrTitlePrefixScope(title, files);
    expect(v.ok).toBe(true);
    expect(v.reason).toBe('changelog-entry-present');
    expect(v.suggestedPrefix).toBeUndefined();
  });

  it('prefers src-present when BOTH are in the diff, so the reason stays readable', () => {
    const v = checkPrTitlePrefixScope('fix: thing', [
      'src/cli/options.ts',
      'changelog.d/entries/2026-09-23-3553-x.md',
    ]);
    expect(v.reason).toBe('src-present');
  });

  it('does NOT count a tooling PR that only touches the directory', () => {
    const pr2811 = [
      '.claude/hooks/flatten-before-rebase-gate.sh',
      '.claude/hooks/flatten-before-rebase-gate.test.sh',
      '.claude/rules/hooks.md',
      '.claude/skills/check-docs/SKILL.md',
      '.claude/skills/work-issues/references/ship.md',
      '.gitignore',
      '.markgate.yml',
      'CLAUDE.md',
      'changelog.d/_archive.md',
      'changelog.d/_header.md',
      'changelog.d/entries/.gitkeep',
      'scripts/assemble-changelog.ts',
      'tests/assemble-changelog-setup.ts',
      'tests/unit/scripts/assemble-changelog.test.ts',
      'tests/unit/scripts/changelog-entry-policy-sync.test.ts',
      'tests/unit/scripts/changelog-entry-size.test.ts',
      'tests/unit/scripts/changelog-entry-uniqueness.test.ts',
      'tests/unit/scripts/changelog-ledger-citation.test.ts',
      'tests/unit/scripts/check-scope-checker-inputs.test.ts',
      'tests/unit/scripts/flatten-gate-file-list-sync.test.ts',
      'tests/unit/scripts/skill-file-payload.test.ts',
      'vite.config.ts',
    ];
    expect(hasChangelogEntry(pr2811)).toBe(false);
    const v = checkPrTitlePrefixScope('fix(changelog): move entries to one file each', pr2811);
    expect(v.ok).toBe(false);
    expect(v.reason).toBe('no-src');
  });

  it('does NOT count a name the ASSEMBLER would refuse to read', () => {
    for (const f of [
      'changelog.d/entries/.gitkeep',
      'changelog.d/entries/README.md',
      'changelog.d/entries/2026-13-01-1-x.md',
      'changelog.d/entries/2026-09-32-1-x.md',
      'changelog.d/entries/2026-09-23-x.md',
      'changelog.d/entries/2026-09-23-1-Mixed-Case.md',
      'changelog.d/entries/2026-09-23-1-x.txt',
      'changelog.d/entries/nested/2026-09-23-1-x.md',
    ]) {
      expect(hasChangelogEntry([f]), f).toBe(false);
      expect(checkPrTitlePrefixScope('fix: thing', [f]).ok, f).toBe(false);
    }
    expect(hasChangelogEntry(['changelog.d/entries/2026-09-23-3540-a-slug.md'])).toBe(true);
  });

  it('is the ENTRIES directory, not changelog.d at large', () => {
    for (const f of ['changelog.d/_header.md', 'changelog.d/_archive.md']) {
      expect(hasChangelogEntry([f]), f).toBe(false);
      expect(checkPrTitlePrefixScope('fix: thing', [f]).ok, f).toBe(false);
    }
  });

  it('anchors the prefix, so a lookalike path does not count', () => {
    for (const f of [
      'foo/changelog.d/entries/2026-09-23-1-x.md',
      'changelog.d/entriesfoo/2026-09-23-1-x.md',
      'changelog.dentries/2026-09-23-1-x.md',
    ]) {
      expect(hasChangelogEntry([f]), f).toBe(false);
    }
  });

  it('the real fragments in this repo all satisfy the gate', () => {
    const dir = join(import.meta.dirname, '..', '..', '..', 'changelog.d', 'entries');
    const real = readdirSync(dir).filter((n) => n !== '.gitkeep');
    expect(real.length, 'no fragment on disk at all -- this loop has no subject').toBeGreaterThan(
      0,
    );
    for (const n of real) {
      expect(hasChangelogEntry([`changelog.d/entries/${n}`]), n).toBe(true);
    }
    expect(hasChangelogEntry(['changelog.d/entries/.gitkeep'])).toBe(false);
  });

  it('still blocks a non-release prefix question it never answered', () => {
    const v = checkPrTitlePrefixScope('chore: thing', ['changelog.d/entries/x.md']);
    expect(v.reason).toBe('non-release-prefix');
  });
});

describe('checkPrTitlePrefixScope — ALLOWS every non-release-triggering type', () => {
  it.each([
    ['chore over .claude only', 'chore(hooks): refactor markgate hooks', CLAUDE_ONLY],
    ['docs over docs only', 'docs: update README', ['docs/foo.md', 'README.md']],
    ['test over tests only', 'test: add coverage', ['tests/unit/foo.test.ts']],
    ['refactor over .claude only', 'refactor(hooks): cleanup', ['.claude/hooks/foo.sh']],
    ['perf over .claude only', 'perf: streamline', ['.claude/hooks/foo.sh']],
    ['style over docs only', 'style: format', ['docs/state-management.md']],
    ['ci over a workflow only', 'ci: update workflow', ['.github/workflows/ci.yml']],
    ['build over package.json only', 'build: bump tsdown', ['package.json']],
  ])('allows %s', (_label, title, files) => {
    const v = checkPrTitlePrefixScope(title, files);
    expect(v.ok).toBe(true);
    expect(v.reason).toBe('non-release-prefix');
  });

  it.each([
    ['revert of a feat with no src/**', 'revert: feat(review-pr): add bucket entry'],
    ['revert of a fix with no src/**', 'revert: fix(hooks): pattern bug'],
  ])('passes %s through', (_label, title) => {
    const v = checkPrTitlePrefixScope(title, ['.claude/skills/review-pr/SKILL.md']);
    expect(v.ok).toBe(true);
    expect(v.reason).toBe('revert');
  });

  it('keeps the release-triggering set to exactly feat and fix', () => {
    expect([...RELEASE_TRIGGERING_PREFIXES]).toEqual(['feat', 'fix']);
  });
});

describe('checkPrTitlePrefixScope — pass-throughs', () => {
  it('passes a non-conventional title over a non-src diff', () => {
    const v = checkPrTitlePrefixScope('Bump dependencies and clean up', CLAUDE_ONLY);
    expect(v.ok).toBe(true);
    expect(v.reason).toBe('not-conventional');
  });

  it('passes an empty title', () => {
    const v = checkPrTitlePrefixScope('', CLAUDE_ONLY);
    expect(v.ok).toBe(true);
    expect(v.reason).toBe('no-title');
  });

  it('passes a whitespace-only title', () => {
    expect(checkPrTitlePrefixScope('   ', CLAUDE_ONLY).reason).toBe('no-title');
  });

  it('passes a feat: title with an empty diff', () => {
    const v = checkPrTitlePrefixScope('feat: add a flag', []);
    expect(v.ok).toBe(true);
    expect(v.reason).toBe('no-diff');
  });

  it('treats a diff of blank lines as empty', () => {
    expect(checkPrTitlePrefixScope('feat: add a flag', ['', '  ']).reason).toBe('no-diff');
  });
});

describe('hasSrcFile — the `src/` prefix is a PATH ANCHOR, not a substring', () => {
  it.each([
    ['src/cli/options.ts', true],
    ['src/a.ts', true],
    ['srcfoo/x.ts', false],
    ['src.ts', false],
    ['docs/src/x.md', false],
    ['tests/integration/src/app.ts', false],
    ['.claude/skills/src/SKILL.md', false],
    ['websrc/x.ts', false],
    ['SRC/x.ts', false],
  ])('%s -> %s', (file, want) => {
    expect(hasSrcFile([file])).toBe(want);
  });

  it('BLOCKS a fix: whose only "src"-looking path is nested', () => {
    const v = checkPrTitlePrefixScope('fix: tweak the sample app', [
      'tests/integration/src/app.ts',
    ]);
    expect(v.ok).toBe(false);
    expect(v.reason).toBe('no-src');
  });
});

describe('suggestPrefix — the hooks heuristic, precedence preserved', () => {
  it.each([
    ['docs/** only', ['docs/a.md', 'docs/b.md'], 'docs'],
    ['README.md only', ['README.md'], 'docs'],
    ['AGENTS.md only', ['AGENTS.md'], 'docs'],
    ['a nested README.md', ['tests/integration/foo/README.md'], 'docs'],
    ['tests/** only', ['tests/unit/a.test.ts'], 'test'],
    ['.claude/** only', ['.claude/hooks/a.sh', '.claude/rules/b.md'], 'chore'],
    ['package.json only', ['package.json'], 'chore(deps)'],
    ['package.json + pnpm-lock.yaml', ['package.json', 'pnpm-lock.yaml'], 'chore(deps)'],
    ['pnpm-lock.yaml only', ['pnpm-lock.yaml'], 'chore(deps)'],
    ['docs + tests mixed', ['docs/a.md', 'tests/unit/a.test.ts'], 'chore'],
    ['docs + .claude mixed', ['docs/a.md', '.claude/hooks/a.sh'], 'chore'],
    ['build / CI files', ['.github/workflows/ci.yml', '.gitignore'], 'chore'],
    ['package.json + a docs file', ['package.json', 'docs/a.md'], 'chore'],
  ])('suggests %s -> %s', (_label, files, want) => {
    expect(suggestPrefix(files)).toBe(want);
  });

  it('falls through to chore on an empty list rather than claiming docs', () => {
    expect(suggestPrefix([])).toBe('chore');
  });
});

describe('formatFailure — the message a maintainer acts on', () => {
  const v = checkPrTitlePrefixScope('fix(hooks): cwd-aware', CLAUDE_ONLY);
  const msg = formatFailure(v);

  it('names the offending prefix and the suggested replacement', () => {
    expect(msg).toContain("prefix 'fix:'");
    expect(msg).toContain('Suggested title prefix, IF the change is not user-visible: chore:');
  });

  it('offers the OTHER remedy too, so the suggestion is not the only route', () => {
    expect(msg).toContain("Otherwise add the changelog entry and keep 'fix:'");
    expect(msg).toContain('changelog.d/entries/**                 -> feat: or fix:');
  });

  it('no longer asserts the change is internal, which was false twice', () => {
    expect(msg).not.toContain('The change is internal');
    expect(msg).toContain('nothing in it claims a user-visible behavior change');
  });

  it('describes the diff by what it LACKS, both arms', () => {
    expect(msg).toContain('no src/**, no changelog.d/entries/** fragment');
  });

  it('does not contradict itself when the author DID write a file there', () => {
    const bad = formatFailure(
      checkPrTitlePrefixScope('fix: thing', ['changelog.d/entries/2026-09-23-x.md', 'package.json']),
    );
    expect(bad).toContain('is listed above but is NOT a');
    expect(bad).toContain('<YYYY-MM-DD>-<issue>-<slug>.md');
  });

  it('stays quiet about the name when nothing in the diff is in that directory', () => {
    expect(msg).not.toContain('is listed above but is NOT a');
  });

  it('lists the changed files that failed the check', () => {
    for (const f of CLAUDE_ONLY) expect(msg).toContain(`  - ${f}`);
  });

  it('carries the full type -> path mapping', () => {
    expect(msg).toContain('src/**                                 -> feat: or fix:');
    expect(msg).toContain('package.json + pnpm-lock.yaml only     -> chore(deps):');
  });

  it('points at the `edited` re-run, which is how a retitle clears the check', () => {
    expect(msg).toContain("re-runs on the 'edited' event");
  });

  it(`truncates the file list past ${MAX_LISTED_FILES} entries`, () => {
    const many = Array.from({ length: 25 }, (_, i) => `docs/f${i}.md`);
    const big = formatFailure(checkPrTitlePrefixScope('feat: many docs', many));
    expect(big).toContain('  - docs/f19.md');
    expect(big).not.toContain('  - docs/f20.md');
    expect(big).toContain(`...truncated (>${MAX_LISTED_FILES} files)`);
  });
});

describe('the CI-only gain: a verdict that was correct at open and stops being correct', () => {
  const title = 'fix(deploy): correct the retry backoff';

  it('passes at open, when the diff still carries a src/** file', () => {
    expect(checkPrTitlePrefixScope(title, ['src/deployment/retry.ts', 'docs/a.md']).ok).toBe(
      true,
    );
  });

  it('FAILS after a later push reverts the last src/** file', () => {
    const v = checkPrTitlePrefixScope(title, ['docs/a.md']);
    expect(v.ok).toBe(false);
    expect(v.reason).toBe('no-src');
  });

  it('FAILS after the title alone is retyped to fix: on an unchanged diff', () => {
    expect(checkPrTitlePrefixScope('chore(hooks): x', CLAUDE_ONLY).ok).toBe(true);
    expect(checkPrTitlePrefixScope('fix(hooks): x', CLAUDE_ONLY).ok).toBe(false);
  });
});

describe('checkSquashSubsumption — the premise that let the commit-side gate be deleted', () => {
  const MEASURED = {
    squash_merge_commit_title: 'PR_TITLE',
    squash_merge_commit_message: 'BLANK',
    allow_merge_commit: false,
    allow_rebase_merge: false,
    allow_squash_merge: true,
  };

  it('holds under the settings measured on this repo', () => {
    const r = checkSquashSubsumption(MEASURED);
    expect(r.ok).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it('breaks when the squash subject can come from a COMMIT', () => {
    const r = checkSquashSubsumption({
      ...MEASURED,
      squash_merge_commit_title: 'COMMIT_OR_PR_TITLE',
    });
    expect(r.ok).toBe(false);
    expect(r.violations[0]).toContain('COMMIT_OR_PR_TITLE');
  });

  it('breaks when the squash BODY carries the branch commit messages', () => {
    const r = checkSquashSubsumption({
      ...MEASURED,
      squash_merge_commit_message: 'COMMIT_MESSAGES',
    });
    expect(r.ok).toBe(false);
    expect(r.violations[0]).toContain('COMMIT_MESSAGES');
  });

  it.each([
    ['merge commits', { allow_merge_commit: true }],
    ['rebase merges', { allow_rebase_merge: true }],
  ])('breaks when %s are re-enabled', (_label, patch) => {
    const r = checkSquashSubsumption({ ...MEASURED, ...patch });
    expect(r.ok).toBe(false);
    expect(r.violations[0]).toContain('non-squash merge');
  });

  it('reports every violated precondition, not just the first', () => {
    const r = checkSquashSubsumption({
      squash_merge_commit_title: 'COMMIT_OR_PR_TITLE',
      squash_merge_commit_message: 'COMMIT_MESSAGES',
      allow_merge_commit: true,
      allow_rebase_merge: true,
    });
    expect(r.violations).toHaveLength(3);
  });

  it('tells the reader what to do about it', () => {
    const msg = formatSubsumptionFailure(
      checkSquashSubsumption({ ...MEASURED, allow_merge_commit: true }).violations,
    );
    expect(msg).toContain('re-introduce a per-commit prefix/scope check');
    expect(msg).toContain('scripts/check-pr-title-prefix-scope.ts');
  });
});

describe('parseFileList', () => {
  it('drops blank lines and trailing CR', () => {
    expect(parseFileList('src/a.ts\r\n\ndocs/b.md\n')).toEqual(['src/a.ts', 'docs/b.md']);
  });

  it('returns an empty list for empty input', () => {
    expect(parseFileList('')).toEqual([]);
    expect(parseFileList('\n\n')).toEqual([]);
  });
});

describe('the CLI names its file source, so a bare invocation cannot HANG', () => {
  const SCRIPT = fileURLToPath(new URL('../../../scripts/check-pr-title-prefix-scope.ts', import.meta.url));
  const run = (args: string[], input = '') =>
    spawnSync(process.execPath, [SCRIPT, ...args], { input, encoding: 'utf8', timeout: 20_000 });

  it('exits 2 with usage when no file source is named, rather than reading stdin', () => {
    const r = run(['--title', 'fix: x']);
    expect(r.signal).toBeNull();
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--files-from -');
  });

  it('prints the changed-file list, and no path in it can forge a command', () => {
    const evil = `src/a${String.fromCodePoint(0x0d)}::stop-commands::x.ts`;
    const r = run(['--title', 'fix: x', '--files-from', '-'], `${evil}\n`);
    expect(r.signal).toBeNull();

    const lines = `${r.stdout}${r.stderr}`.split(/\r\n|\r|\n/);
    expect(
      lines.some((l) => l.trimStart().startsWith('::stop-commands::')),
      'a fork-controlled path forged a workflow command',
    ).toBe(false);
    expect(r.stdout).toContain('Changed files (1)');
    expect(r.stdout).toContain('src/a');
  });

  it('still accepts stdin, spelled explicitly', () => {
    const r = run(['--title', 'fix: x', '--files-from', '-'], 'src/a.ts\n');
    expect(r.signal).toBeNull();
    expect(r.status).toBe(0);
  });

  it('and stdin carrying no src/** file still FAILS — the check is not bypassed by the spelling', () => {
    const r = run(['--title', 'fix: x', '--files-from', '-'], 'docs/a.md\n');
    expect(r.signal).toBeNull();
    expect(r.status).toBe(1);
  });
});

describe('--check-settings, the CLI mode the squash-subsumption audit runs', () => {
  const SCRIPT = fileURLToPath(new URL('../../../scripts/check-pr-title-prefix-scope.ts', import.meta.url));
  // Deliberately not shared with the function-level fixture, so editing one cannot change what
  // both test.
  const MEASURED = {
    squash_merge_commit_title: 'PR_TITLE',
    squash_merge_commit_message: 'BLANK',
    allow_merge_commit: false,
    allow_rebase_merge: false,
    allow_squash_merge: true,
  };
  const settingsFile = (settings: Record<string, unknown>): string => {
    const f = join(mkdtempSync(join(tmpdir(), 'ptps-')), 'repo-settings.json');
    writeFileSync(f, JSON.stringify(settings));
    return f;
  };
  const run = (args: string[]) =>
    spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 30_000 });

  it('exits 0 when every precondition holds', () => {
    const r = run(['--check-settings', settingsFile(MEASURED)]);
    expect(r.signal).toBeNull();
    expect(r.status).toBe(0);
  });

  it.each([
    ['squash_merge_commit_title', 'COMMIT_OR_PR_TITLE'],
    ['squash_merge_commit_message', 'COMMIT_MESSAGES'],
    ['allow_merge_commit', true],
    ['allow_rebase_merge', true],
  ])('exits 1 and names %s when it changes', (key, value) => {
    const r = run(['--check-settings', settingsFile({ ...MEASURED, [key]: value })]);
    expect(r.signal).toBeNull();
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain(key);
  });

  it('refuses a settings file it cannot read, rather than reporting the premise holds', () => {
    const r = run(['--check-settings', join(tmpdir(), 'ptps-does-not-exist.json')]);
    expect(r.signal).toBeNull();
    // Exactly 2, not just non-zero: an uncaught ENOENT exits 1, which looks like a real settings
    // violation.
    expect(r.status).toBe(2);
  });
});

describe('settings the token cannot SEE are reported as unverified, never as a verdict', () => {
  // Without admin rights GitHub returns null for all five fields, merge-method booleans included.
  const CI_TOKEN_VIEW = {
    squash_merge_commit_title: null,
    squash_merge_commit_message: null,
    allow_merge_commit: null,
    allow_rebase_merge: null,
    allow_squash_merge: null,
  } as unknown as Parameters<typeof checkSquashSubsumption>[0];

  const ADMIN_VIEW = {
    squash_merge_commit_title: 'PR_TITLE',
    squash_merge_commit_message: 'BLANK',
    allow_merge_commit: false,
    allow_rebase_merge: false,
    allow_squash_merge: true,
  } as unknown as Parameters<typeof checkSquashSubsumption>[0];

  it("reports unreadable, not a violation, on CI's actual view", () => {
    const r = checkSquashSubsumption(CI_TOKEN_VIEW);
    expect(r.unreadable).toBe(true);
    expect(r.ok).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it('treats a PARTIALLY readable response as unreadable too', () => {
    for (const missing of [
      'squash_merge_commit_title',
      'squash_merge_commit_message',
      'allow_merge_commit',
      'allow_rebase_merge',
    ] as const) {
      const partial = { ...ADMIN_VIEW, [missing]: null } as typeof ADMIN_VIEW;
      expect(checkSquashSubsumption(partial).unreadable, `${missing} absent`).toBe(true);
    }
  });

  it('STILL fails a real violation once the settings ARE readable', () => {
    const r = checkSquashSubsumption({ ...ADMIN_VIEW, allow_merge_commit: true });
    expect(r.unreadable).toBe(false);
    expect(r.ok).toBe(false);
    expect(r.violations.join(' ')).toContain('allow_merge_commit');
  });

  it('does not claim it verified anything when it could not see the settings', () => {
    const f = join(mkdtempSync(join(tmpdir(), 'ptps-ci-')), 'repo-settings.json');
    writeFileSync(f, JSON.stringify(CI_TOKEN_VIEW));
    const r = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('../../../scripts/check-pr-title-prefix-scope.ts', import.meta.url)),
        '--check-settings',
        f,
      ],
      { encoding: 'utf8', timeout: 30_000 },
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('NOT VERIFIED');
    expect(r.stdout).not.toContain('merge methods are squash-only');
    expect(r.stdout).not.toContain('premise holds');
  });
});
