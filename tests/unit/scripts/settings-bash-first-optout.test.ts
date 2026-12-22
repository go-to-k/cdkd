import { afterAll, describe, it, expect, vi } from 'vite-plus/test';
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';

/**
 * Keep `CLAUDE_CODE_THRIFTY_SONIC` pinned off in repo settings: when on, files are edited via
 * Bash, bypassing Edit|Write hooks and `paths:`-scoped rules.
 */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SETTINGS = join(repoRoot, '.claude', 'settings.json');

const PROJECT_DIR_PREFIX = '${CLAUDE_PROJECT_DIR:-.}';
const OWNER_GATE_SCRIPT = '.claude/hooks/worktree-owner-gate.sh';
const LINT_FIX_SCRIPT = '.claude/hooks/lint-fix-on-edit.sh';
const LOCAL_SETTINGS = '.claude/settings.local.json';

const PINNED_OFF = '0';

/**
 * Bump both only after re-probing: at "1" `claude -p` must report `Do your work through the Bash
 * tool` PRESENT in context, at "0" ABSENT.
 */
const PROBED_CLAUDE_VERSION = '2.1.263';
const PROBED_ON = '2026-09-07';

/**
 * Ignore the patch version on purpose: an exact pin fails so often that it gets bumped without
 * re-probing.
 */
function minorOf(version: string): string {
  return version.split('.').slice(0, 2).join('.');
}

function installedClaudeVersion(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const resolved = resolveClaudeBin(env);
  return resolved === undefined ? undefined : readClaudeVersion(resolved);
}

/**
 * Don't spawn bare `claude`: a dangling symlink mid-update falls through to a stale install. No
 * `path.resolve`: its `..` folding can misresolve.
 */
function resolveClaudeBin(env: NodeJS.ProcessEnv): ResolvedClaude | undefined {
  const override = env['CDKD_CLAUDE_BIN'];
  if (override !== undefined) return { bin: override, override: true };
  const path = env['PATH'];
  if (path === undefined) {
    throw new Error('PATH is unset, so the first `claude` on it cannot be named.');
  }
  for (const segment of path.split(delimiter)) {
    const dir = segment === '' ? '.' : segment;
    const candidate = `${isAbsolute(dir) ? dir : `${process.cwd()}/${dir}`}/claude`;
    try {
      lstatSync(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
    }
    return { bin: candidate, override: false };
  }
  return undefined;
}

interface ResolvedClaude {
  bin: string;
  override: boolean;
}

function readClaudeVersion({ bin, override }: ResolvedClaude): string | undefined {
  const res = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 30_000 });
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' && override) return undefined;
    throw new Error(
      `\`${bin} --version\` could not be run: ${code ?? res.error.message}` +
        (code === 'ENOENT'
          ? '. It is the first `claude` on PATH, so an install is in progress or broken ' +
            '-- re-run once it settles; a later PATH entry is deliberately not tried.'
          : '')
    );
  }
  if (res.status !== 0) {
    throw new Error(`\`${bin} --version\` exited ${res.status}: ${(res.stderr ?? '').trim()}`);
  }
  const out = (res.stdout ?? '').trim();
  const version = /^(\d+\.\d+\.\d+)/.exec(out)?.[1];
  if (version === undefined) {
    throw new Error(
      `no version could be read from \`${bin} --version\` (${JSON.stringify(out)}). ` +
        'If Claude Code reworked that line, re-run both probe arms (THE PROBE, ' +
        "in this test file's header) before touching this test.",
    );
  }
  return version;
}

interface HookSpec {
  type?: string;
  command?: string;
}
interface HookEntry {
  matcher?: string;
  hooks?: HookSpec[];
}
interface Settings {
  env?: Record<string, string>;
  hooks?: Record<string, HookEntry[]>;
}

const settings = JSON.parse(readFileSync(SETTINGS, 'utf8')) as Settings;

const LINT_FIX_IN_COMMAND_POSITION = /(?:^|[;&|(]\s*)vp run lint:fix(?![\w:.-])/;

/**
 * Mirrors Claude Code: ''/'*' match all; `[a-zA-Z0-9_|, -]+` is a name list split on `|` or `,`;
 * else a RegExp, matching nothing if invalid.
 */
function selectsTool(matcher: string | undefined, tool: string): boolean {
  const m = matcher ?? '';
  if (m === '' || m === '*') return true;
  if (/^[a-zA-Z0-9_|, -]+$/.test(m)) {
    return m
      .split(/[|,]/)
      .map((a) => a.trim())
      .filter(Boolean)
      .includes(tool);
  }
  try {
    return new RegExp(m).test(tool);
  } catch {
    return false;
  }
}

function registeredScript(hook: HookSpec | undefined): string | undefined {
  if (hook?.type !== 'command') return undefined;
  const command = hook.command;
  if (!command?.startsWith(PROJECT_DIR_PREFIX)) return undefined;
  const rest = command.slice(PROJECT_DIR_PREFIX.length);
  return /^\/[\w./-]+\.sh$/.test(rest) ? rest.slice(1) : undefined;
}

function entriesRunningScript(event: string, script: string): HookEntry[] {
  return (settings.hooks?.[event] ?? []).filter((e) =>
    (e.hooks ?? []).some((h) => registeredScript(h) === script),
  );
}

describe('.claude/settings.json bash-first opt-out', () => {
  it('pins CLAUDE_CODE_THRIFTY_SONIC off', () => {
    const value = settings.env?.CLAUDE_CODE_THRIFTY_SONIC;
    expect(
      value,
      'env.CLAUDE_CODE_THRIFTY_SONIC is missing from .claude/settings.json; ' +
        'without it a contributor in the bash-first cohort silently loses ' +
        'worktree-owner-gate, the lint:fix PostToolUse entry, and every ' +
        'paths:-scoped rule file',
    ).toBeDefined();
    expect(value).toBe(PINNED_OFF);
  });

  it('still has the file-tool-only surfaces the pin protects', () => {
    const ownerGate = entriesRunningScript('PreToolUse', OWNER_GATE_SCRIPT);
    expect(ownerGate.length, `expected exactly one entry running ${OWNER_GATE_SCRIPT}`).toBe(1);
    expect(existsSync(join(repoRoot, OWNER_GATE_SCRIPT))).toBe(true);
    // A non-executable hook exits 126, which PreToolUse treats as non-blocking, so the guard goes
    // silently inert.
    expect(() =>
      accessSync(join(repoRoot, OWNER_GATE_SCRIPT), constants.X_OK),
    ).not.toThrow();
    const staged = spawnSync('git', ['-C', repoRoot, 'ls-files', '--stage', '--', OWNER_GATE_SCRIPT], {
      encoding: 'utf8',
    });
    expect(staged.status).toBe(0);
    expect(
      (staged.stdout ?? '').split(/\s/)[0],
      `${OWNER_GATE_SCRIPT} is not mode 100755 in the index; a fresh clone would ` +
        'get a non-executable hook, which exits 126 and does not block',
    ).toBe('100755');

    const ownerMatcher = ownerGate[0]?.matcher;
    for (const tool of ['Edit', 'Write', 'NotebookEdit']) {
      expect(selectsTool(ownerMatcher, tool), `guard no longer selects ${tool}`).toBe(true);
    }
    expect(selectsTool(ownerMatcher, 'Bash')).toBe(false);

    const lintFix = entriesRunningScript('PostToolUse', LINT_FIX_SCRIPT);
    expect(lintFix.length, `expected exactly one entry running ${LINT_FIX_SCRIPT}`).toBe(1);
    const lintBody = readFileSync(join(repoRoot, LINT_FIX_SCRIPT), 'utf8')
      .split('\n')
      .filter((l) => !/^\s*#/.test(l));
    expect(
      lintBody.some((l) => LINT_FIX_IN_COMMAND_POSITION.test(l.trim())),
      `${LINT_FIX_SCRIPT} no longer runs \`vp run lint:fix\` in command position`,
    ).toBe(true);
    const lintMatcher = lintFix[0]?.matcher;
    for (const tool of ['Edit', 'Write']) {
      expect(selectsTool(lintMatcher, tool), `formatter no longer selects ${tool}`).toBe(true);
    }
    expect(selectsTool(lintMatcher, 'Bash')).toBe(false);

  });

  it('keeps the local override out of the repo', () => {
    // `-v` and the source assertion are needed: a developer's global gitignore can also cover this
    // path.
    const ignored = spawnSync('git', ['-C', repoRoot, 'check-ignore', '-v', LOCAL_SETTINGS], {
      encoding: 'utf8',
    });
    expect(
      ignored.status,
      `${LOCAL_SETTINGS} is not ignored by git; a committed one would outrank ` +
        '.claude/settings.json and silently beat the bash-first pin',
    ).toBe(0);
    expect(
      (ignored.stdout ?? '').trim(),
      `${LOCAL_SETTINGS} is ignored, but not by this repo's own .gitignore -- a ` +
        "global or per-user ignore file covers it on THIS machine and nobody else's",
    ).toMatch(/^\.gitignore:/);

    const tracked = spawnSync('git', ['-C', repoRoot, 'ls-files', '--', LOCAL_SETTINGS], {
      encoding: 'utf8',
    });
    expect(tracked.status).toBe(0);
    expect(
      (tracked.stdout ?? '').trim(),
      `${LOCAL_SETTINGS} is TRACKED; being gitignored does not untrack a file ` +
        'that was already added',
    ).toBe('');
  });

  it(
    'still runs on the Claude Code line the pin was measured against',
    () => {
      expect(PROBED_CLAUDE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
      expect(PROBED_ON).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      const installed = installedClaudeVersion();
      if (installed === undefined) {
        return;
      }

      expect(
        minorOf(installed),
        `the bash-first pin was measured against Claude Code ${PROBED_CLAUDE_VERSION} ` +
          `on ${PROBED_ON}; ${installed} is a different line. Re-run BOTH probe arms ` +
          "(THE PROBE, in this test file's header: value flipped to \"1\" must answer PRESENT, \"0\" " +
          'must answer ABSENT), then update PROBED_CLAUDE_VERSION and PROBED_ON ' +
          'together. Do not bump them without re-probing.',
      ).toBe(minorOf(PROBED_CLAUDE_VERSION));
    },
    60_000,
  );
});

describe('which `claude` the version case reads (go-to-k/cdkd#3830)', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'cdkd-claude-bin-'));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  let n = 0;
  const dir = (): string => {
    const d = join(scratch, `d${n++}`);
    mkdirSync(d);
    return d;
  };
  const script = (version: string): string => {
    const d = dir();
    writeFileSync(join(d, 'claude'), `#!/bin/sh\necho "${version} (Claude Code)"\n`);
    chmodSync(join(d, 'claude'), 0o755);
    return d;
  };
  const link = (target: string): string => {
    const d = dir();
    symlinkSync(target, join(d, 'claude'));
    return d;
  };
  const pathOf = (...dirs: string[]): NodeJS.ProcessEnv => ({ PATH: dirs.join(delimiter) });

  it('a DANGLING first entry throws instead of reading a later, older install', () => {
    const dangling = link(join(scratch, 'mid-update-target'));
    const read = (): unknown => installedClaudeVersion(pathOf(dangling, script('1.0.3')));
    expect(read).toThrow(/first `claude` on PATH, so an install is in progress or broken/);
    expect(read, 'the message must name the dangling entry').toThrow(join(dangling, 'claude'));
  });

  it('a DANGLING first entry with nothing after it throws instead of reading ABSENT', () => {
    const dangling = link(join(scratch, 'mid-update-target-2'));
    expect(() => installedClaudeVersion(pathOf(dangling))).toThrow(/ENOENT/);
  });

  it('the first `claude` on PATH wins over a later one', () => {
    expect(installedClaudeVersion(pathOf(script('2.1.263'), script('1.0.3')))).toBe('2.1.263');
  });

  it('no `claude` anywhere on PATH is the only ABSENT', () => {
    expect(installedClaudeVersion(pathOf(dir(), dir()))).toBeUndefined();
  });

  it('a PATH segment that is a FILE names nothing, so the walk goes on (ENOTDIR)', () => {
    const asFile = join(dir(), 'not-a-dir');
    writeFileSync(asFile, '');
    expect(installedClaudeVersion(pathOf(asFile, script('2.1.263')))).toBe('2.1.263');
  });

  it('an UNSET PATH throws rather than guessing a default search path', () => {
    expect(() => installedClaudeVersion({})).toThrow(/PATH is unset/);
  });

  it('a target removed between resolution and spawn throws instead of reading ABSENT', () => {
    const target = join(script('2.1.263'), 'claude');
    const linked = link(target);
    const resolved = resolveClaudeBin(pathOf(linked));
    expect(resolved, 'the live symlink must resolve').toEqual({
      bin: join(linked, 'claude'),
      override: false,
    });
    expect(readClaudeVersion(resolved!), 'the premise: it answers while live').toBe('2.1.263');
    rmSync(target);
    expect(() => readClaudeVersion(resolved!)).toThrow(/ENOENT/);
  });

  it('a DIRECTORY or NON-EXECUTABLE first `claude` throws rather than reading a later one', () => {
    const asDir = dir();
    mkdirSync(join(asDir, 'claude'));
    const notExec = dir();
    writeFileSync(join(notExec, 'claude'), '#!/bin/sh\necho "9.9.9 (Claude Code)"\n');
    chmodSync(join(notExec, 'claude'), 0o644);
    expect(() => installedClaudeVersion(pathOf(asDir, script('2.1.263')))).toThrow(/EACCES/);
    expect(() => installedClaudeVersion(pathOf(notExec, script('2.1.263')))).toThrow(/EACCES/);
  });

  it('resolves a RELATIVE segment to an absolute path, so the spawn cannot re-search PATH', () => {
    const dangling = link(join(scratch, 'mid-update-target-3'));
    const segment = relative(process.cwd(), dangling);
    expect(segment.startsWith('/'), 'the premise: the segment is relative').toBe(false);
    const resolved = resolveClaudeBin(pathOf(segment, script('1.0.3')));
    expect(resolved?.override).toBe(false);
    expect(isAbsolute(resolved!.bin), 'the spawn must not re-search PATH').toBe(true);
    expect(resolve(resolved!.bin)).toBe(join(dangling, 'claude'));
  });

  it('does not fold `..` lexically: a segment through a MISSING directory reaches nothing', () => {
    const real = script('2.1.263');
    const tail = `/../${relative(scratch, real)}`;
    for (const throughMissing of [
      `${join(scratch, 'no-such-dir')}${tail}`,
      `${relative(process.cwd(), join(scratch, 'no-such-dir'))}${tail}`,
    ]) {
      expect(
        resolve(throughMissing, 'claude'),
        `the premise: folding WOULD reach it from ${throughMissing}`
      ).toBe(join(real, 'claude'));
      expect(installedClaudeVersion({ PATH: throughMissing })).toBeUndefined();
    }
  });

  // Root can search a mode-000 directory, so the refusal cannot be staged.
  it.skipIf(process.getuid?.() === 0)(
    'a first PATH directory it may not SEARCH throws, not reads ABSENT or a later one',
    () => {
      const locked = script('2.1.263');
      chmodSync(locked, 0o000);
      try {
        let premise: string | undefined;
        try {
          lstatSync(join(locked, 'claude'));
        } catch (err) {
          premise = (err as NodeJS.ErrnoException).code;
        }
        expect(premise, 'the premise: the directory refuses the lookup').toBe('EACCES');
        expect(() => installedClaudeVersion(pathOf(dir(), locked))).toThrow(/EACCES/);
        expect(() => installedClaudeVersion(pathOf(locked, script('2.1.263')))).toThrow(/EACCES/);
        expect(() =>
          installedClaudeVersion(pathOf(link(join(locked, 'claude')), script('2.1.263')))
        ).toThrow(/EACCES/);
      } finally {
        chmodSync(locked, 0o755);
      }
    },
  );

  it('a symlink LOOP named first throws rather than reading a later one', () => {
    const looped = dir();
    symlinkSync(join(looped, 'claude'), join(looped, 'claude'));
    expect(() => installedClaudeVersion(pathOf(looped, script('2.1.263')))).toThrow(/ELOOP/);
  });

  it('reads an EMPTY segment as the current directory, as the exec search does', () => {
    const here = script('2.1.263');
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(here);
    try {
      expect(installedClaudeVersion({ PATH: `${delimiter}${script('1.0.3')}` })).toBe('2.1.263');
    } finally {
      cwd.mockRestore();
    }
  });

  it('CDKD_CLAUDE_BIN keeps its meaning: a missing override still reads ABSENT', () => {
    expect(
      installedClaudeVersion({ CDKD_CLAUDE_BIN: join(scratch, 'no-such-claude') })
    ).toBeUndefined();
  });

  it('CDKD_CLAUDE_BIN, when it answers, is read ahead of PATH', () => {
    expect(
      installedClaudeVersion({
        CDKD_CLAUDE_BIN: join(script('2.1.263'), 'claude'),
        PATH: script('1.0.3'),
      })
    ).toBe('2.1.263');
  });
});
