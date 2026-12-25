import { beforeAll, describe, it, expect } from 'vite-plus/test';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  BINARY_EXTENSIONS,
  describeFinding,
  findControlBytes,
  isBinaryPath,
  type ControlByteFinding,
} from '../../../scripts/check-source-control-bytes.js';

const REPO_ROOT = join(import.meta.dirname, '../../..');

const PROBE_PREFIX = '.source-control-bytes-probe-';

function trackedFiles(): string[] {
  return execFileSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
}

/** `maxBuffer`: the untracked listing is unbounded and can overflow the 1 MB default (ENOBUFS). */
function untrackedFiles(): string[] {
  return execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean);
}

const enc = (s: string) => new TextEncoder().encode(s);

describe('findControlBytes', () => {
  it('accepts ordinary text, including TAB and LF', () => {
    expect(findControlBytes(enc('const a = 1;\n\tconst b = 2;\n'))).toEqual([]);
  });

  it('flags a raw NUL and reports its offset and line', () => {
    const findings = findControlBytes(enc("line1\nconst sep = '\u0000';\n"));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toEqual({ byte: 0, offset: 19, line: 2 });
  });

  it('does NOT flag the two-character \\0 escape, which is the fix', () => {
    expect(findControlBytes(enc("const sep = '\\0';\n"))).toEqual([]);
  });

  it('flags other C0 control bytes and DEL', () => {
    const bytes = findControlBytes(
      new Uint8Array([0x61, 0x1b, 0x0a, 0x62, 0x07, 0x0a, 0x63, 0x7f]),
    ).map((f) => f.byte);
    expect(bytes).toEqual([0x1b, 0x07, 0x7f]);
  });

  it('flags CR, because this repo is LF-only', () => {
    expect(findControlBytes(enc('a\r\nb\n')).map((f) => f.byte)).toEqual([0x0d]);
  });

  it('caps the ALLOCATION at `limit`, not just the display', () => {
    const many = new Uint8Array(1000).fill(0x00);
    expect(findControlBytes(many, 5)).toHaveLength(5);
    expect(findControlBytes(many)).toHaveLength(64);
  });

  it('reports EVERY occurrence rather than short-circuiting', () => {
    const findings = findControlBytes(new Uint8Array([0x00, 0x0a, 0x00, 0x0a, 0x00]));
    expect(findings.map((f) => f.line)).toEqual([1, 2, 3]);
  });
});

describe('isBinaryPath', () => {
  it.each(['assets/cdk-vs-cdkd.gif', 'a/b.PNG', 'x.woff2'])('exempts %s', (p) => {
    expect(isBinaryPath(p)).toBe(true);
  });

  it.each(['src/a.ts', 'docs/b.md', 'Makefile', 'scripts/c.mjs'])('does not exempt %s', (p) => {
    expect(isBinaryPath(p)).toBe(false);
  });

  it('scopes the extension to the BASENAME, not the whole path', () => {
    expect(isBinaryPath('foo.gif/baz')).toBe(false);
    expect(isBinaryPath('a.png/b/c.ts')).toBe(false);
    expect(isBinaryPath('foo.gif/bar.png')).toBe(true);
  });

  it('keeps dotfiles and extension-less files under check', () => {
    expect(isBinaryPath('.gitignore')).toBe(false);
    expect(isBinaryPath('.mise.toml')).toBe(false);
    expect(isBinaryPath('LICENSE')).toBe(false);
    expect(isBinaryPath('dir/.env')).toBe(false);
  });
});

describe('describeFinding', () => {
  it('names the file, position, consequence and the exact escape to use', () => {
    const message = describeFinding('src/x.ts', { byte: 0, offset: 17230, line: 435 });
    expect(message).toContain('src/x.ts:435');
    expect(message).toContain('offset 17230');
    expect(message).toContain('BINARY');
    expect(message).toContain("'\\0'");
  });

  it('renders a non-NUL byte as a \\u escape', () => {
    expect(describeFinding('src/x.ts', { byte: 0x1b, offset: 5, line: 1 })).toContain("'\\u001b'");
  });

  it('does NOT claim grep-blindness for a byte that does not cause it', () => {
    const esc = describeFinding('src/x.ts', { byte: 0x1b, offset: 5, line: 1 });
    expect(esc).not.toContain('treat the whole file as BINARY');
    expect(esc).toContain('not valid');
    expect(describeFinding('src/x.ts', { byte: 0, offset: 5, line: 1 })).toContain(
      'treat the whole file as BINARY'
    );
  });

  it('qualifies the escape remedy by language instead of stating it flatly', () => {
    const nul = describeFinding('a/b.json', { byte: 0, offset: 1, line: 1 });
    expect(nul).toContain('JS/TS string literal');
    expect(nul).toMatch(/JSON|without string escapes/);
    expect(nul).toContain('BINARY_EXTENSIONS');
    expect(nul).toMatch(/UNTRACKED local scratch file/);
    expect(nul).toContain('gitignore');
  });

  it('tells a CR to convert line endings rather than to use an escape', () => {
    const cr = describeFinding('src/x.ts', { byte: 0x0d, offset: 5, line: 1 });
    expect(cr).toContain('LF');
    expect(cr).not.toContain("'\\u000d'");
  });
});

/**
 * Bounds a hang, not latency: the sweep reads thousands of files and can exceed the 5 s default on
 * a loaded machine.
 */
const SWEEP_TIMEOUT_MS = 60_000;

/** `undefined` when `path` is not a readable regular file. */
function findingsIn(path: string): ControlByteFinding[] | undefined {
  const full = join(REPO_ROOT, path);
  try {
    return statSync(full).isFile() ? findControlBytes(readFileSync(full)) : undefined;
  } catch {
    return undefined;
  }
}

/** Tracked files only: the probes below create and remove untracked ones between sweeps. */
const trackedFindings = new Map<string, ControlByteFinding[] | undefined>();

function trackedFindingsIn(path: string): ControlByteFinding[] | undefined {
  if (!trackedFindings.has(path)) trackedFindings.set(path, findingsIn(path));
  return trackedFindings.get(path);
}

function sweepTree(): { offenders: string[]; tracked: string[]; untracked: string[] } {
  const offenders: string[] = [];
  const read = { tracked: [] as string[], untracked: [] as string[] };

  for (const [origin, paths, findingsOf] of [
    ['tracked', trackedFiles(), trackedFindingsIn],
    ['untracked', untrackedFiles(), findingsIn],
  ] as const) {
    for (const path of paths) {
      if (isBinaryPath(path)) continue;
      const findings = findingsOf(path);
      if (findings === undefined) continue;
      read[origin].push(path);
      for (const finding of findings.slice(0, 5)) {
        offenders.push(describeFinding(path, finding));
      }
      if (findings.length > 5) {
        offenders.push(`${path}: ...and ${findings.length - 5} more control bytes`);
      }
    }
  }

  return { offenders, ...read };
}

describe('the working tree', () => {
  it('has no stray control bytes in any text file, tracked or untracked', () => {
    expect(sweepTree().offenders).toEqual([]);
  }, SWEEP_TIMEOUT_MS);

  it('actually READ a realistic number of TRACKED files, so a broken sweep cannot pass vacuously', () => {
    expect(sweepTree().tracked.length).toBeGreaterThan(2500);
  }, SWEEP_TIMEOUT_MS);

  it.each([
    ['.ts', 1000],
    ['.json', 800],
    ['.sh', 200],
    ['.md', 100],
  ])('actually READ the tracked %s files (floor %i), so exempting them by extension fails', (ext, floor) => {
    const read = sweepTree().tracked.filter((p) => p.endsWith(ext));
    expect(read.length).toBeGreaterThan(floor);
  }, SWEEP_TIMEOUT_MS);

  it.each([
    'src/provisioning/providers/efs-provider.ts',
    'src/provisioning/providers/efs/file-system-create.ts',
    'src/provisioning/providers/idempotency-token.ts',
  ])('keeps a raw NUL out of %s, where the creation-token derivation lives', (rel) => {
    const source = readFileSync(join(REPO_ROOT, rel), 'utf8');
    expect(source.length).toBeGreaterThan(0);
    expect(source.includes('\u0000')).toBe(false);
  });
});

describe('the untracked half of the working tree', () => {
  const probeRoot = `${PROBE_PREFIX}${process.pid}`;

  // Remove leftover probes from any pid, or they fail every later sweep. Unsafe if two runs of
  // this file share a worktree.
  beforeAll(() => {
    for (const entry of readdirSync(REPO_ROOT)) {
      if (entry.startsWith(PROBE_PREFIX)) {
        rmSync(join(REPO_ROOT, entry), { recursive: true, force: true });
      }
    }
  });

  function withProbe(relative: string, contents: string, body: (relative: string) => void): void {
    // Deletion safety: cleanup recursively removes the first path segment, so `/x` or `../x` would
    // wipe the repo root or its parent.
    if (!relative.startsWith(PROBE_PREFIX)) {
      throw new Error(`probe path must start with ${PROBE_PREFIX}, got: ${relative}`);
    }
    const absolute = join(REPO_ROOT, relative);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, contents);
    try {
      body(relative);
    } finally {
      rmSync(join(REPO_ROOT, relative.split('/')[0]!), { recursive: true, force: true });
    }
    expect(existsSync(absolute)).toBe(false);
  }

  it('READS a freshly written untracked file in a SUBDIRECTORY and REPORTS a raw NUL in it', () => {
    // Keep the probe nested and `.ts`: it proves the untracked walk descends and does not exempt
    // `.ts`.
    withProbe(`${probeRoot}/nested/stray.ts`, "const sep = '\u0000';\n", (relative) => {
      const { offenders, tracked, untracked } = sweepTree();
      expect(untracked).toContain(relative);
      expect(tracked).not.toContain(relative);
      expect(offenders.filter((o) => o.startsWith(`${relative}:`))).toEqual([
        describeFinding(relative, { byte: 0, offset: 13, line: 1 }),
      ]);
    });
  }, SWEEP_TIMEOUT_MS);

  it('reads a CLEAN untracked file at the repo ROOT without reporting it', () => {
    // Keep this probe at the repo root: the nested case above does not cover root-level files.
    withProbe(`${probeRoot}-clean.ts`, "const sep = '\\0';\n", (relative) => {
      const { offenders, untracked } = sweepTree();
      expect(untracked).toContain(relative);
      expect(offenders.filter((o) => o.startsWith(`${relative}:`))).toEqual([]);
    });
  }, SWEEP_TIMEOUT_MS);

  it('leaves a GITIGNORED file out of the population entirely', () => {
    withProbe(`${probeRoot}.tmp`, "const sep = '\u0000';\n", (relative) => {
      const { offenders, untracked, tracked } = sweepTree();
      // Keep the positive assertion: the others are absences, which an empty sweep also satisfies.
      expect(tracked).toContain('package.json');
      expect(untracked).not.toContain(relative);
      expect(tracked).not.toContain(relative);
      expect(offenders.filter((o) => o.startsWith(`${relative}:`))).toEqual([]);
    });
  }, SWEEP_TIMEOUT_MS);
});

describe('BINARY_EXTENSIONS', () => {
  it('is lowercase and dot-prefixed, which isBinaryPath relies on', () => {
    for (const ext of BINARY_EXTENSIONS) {
      expect(ext).toBe(ext.toLowerCase());
      expect(ext.startsWith('.')).toBe(true);
    }
  });
});
