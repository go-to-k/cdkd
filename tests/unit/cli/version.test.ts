import { describe, it, expect } from 'vite-plus/test';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  mkdtempSync,
  writeFileSync,
  copyFileSync,
  rmSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, sep } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, '..', '..', '..');
const cliPath = join(repoRoot, 'dist', 'cli.js');
const pkgPath = join(repoRoot, 'package.json');

/**
 * Skip without dist/, except where CDKD_EXPECT_DIST is set after a build. Not keyed on CI: unbuilt
 * jobs set it too.
 */
const distMissing = !existsSync(cliPath);
const skipUnbuilt = distMissing && !process.env['CDKD_EXPECT_DIST'];

function requireBuiltCli(): void {
  expect(
    distMissing,
    'CDKD_EXPECT_DIST is set but dist/cli.js is absent — `vp run build` must ' +
      'run before `vp run test` in .github/workflows/ci.yml. These tests are ' +
      'the only coverage of the --version fast path, so a skip here is a ' +
      'silently disarmed fence.'
  ).toBe(false);
}

function versionMismatchHint(distMtimeMs: number, pkgMtimeMs: number): string {
  if (distMtimeMs < pkgMtimeMs) {
    return (
      'dist/cli.js is OLDER than package.json, so this is a STALE BUILD, not a ' +
      'version-baking defect — run `vp run build`, then re-run the suite. A rebase ' +
      'crossing a `chore(release)` commit produces exactly this.'
    );
  }
  if (distMtimeMs === pkgMtimeMs) {
    return (
      'dist/cli.js and package.json share an mtime, so which one is stale cannot be ' +
      'read off the filesystem — run `vp run build` to rule out a stale build first, ' +
      'and only then look at how the version is baked in.'
    );
  }
  return (
    'the built CLI reports a version package.json does not carry, and dist/cli.js is ' +
    'NEWER than package.json — so a rebuild will not fix it; the version is baked in ' +
    'by the build, so look there.'
  );
}

const CLI_SPAWN_TIMEOUT_MS = 30_000;

const ENTRY_CHUNK_MAX_BYTES = 64 * 1024;

// Deliberately not under skipIf(skipUnbuilt): this must run without dist/.
describe('versionMismatchHint', () => {
  it('names a stale build when dist/ predates package.json', () => {
    const msg = versionMismatchHint(1_000, 2_000);
    expect(msg).toContain('STALE BUILD');
    expect(msg).toContain('vp run build');
  });

  it('refuses to guess when the two share an mtime', () => {
    const msg = versionMismatchHint(2_000, 2_000);
    expect(msg).toContain('share an mtime');
    expect(msg).not.toContain('STALE BUILD');
    expect(msg).not.toContain('NEWER');
  });

  it('points at the build rather than a rebuild when dist/ is newer', () => {
    const msg = versionMismatchHint(3_000, 2_000);
    expect(msg).toContain('NEWER');
    expect(msg).not.toContain('STALE BUILD');
  });
});

describe('cdkd --version', () => {
  it.skipIf(skipUnbuilt)(
    'reports the version baked in from package.json',
    () => {
      requireBuiltCli();
      const { version } = JSON.parse(readFileSync(pkgPath, 'utf-8'));
      const output = execFileSync('node', [cliPath, '--version'], {
        encoding: 'utf-8',
      }).trim();

      expect(
        output,
        versionMismatchHint(statSync(cliPath).mtimeMs, statSync(pkgPath).mtimeMs)
      ).toBe(version);
    },
    CLI_SPAWN_TIMEOUT_MS,
  );

  it.skipIf(skipUnbuilt)(
    'answers from the entry chunk, which carries no command tree (issue #2002)',
    () => {
      requireBuiltCli();
      const entry = readFileSync(cliPath, 'utf-8');

      expect(entry).toMatch(/import\(["'][^"']*program[^"']*["']\)/);

      expect(statSync(cliPath).size).toBeLessThan(ENTRY_CHUNK_MAX_BYTES);
    },
    CLI_SPAWN_TIMEOUT_MS,
  );

  it.skipIf(skipUnbuilt)(
    'answers --version with the command tree stubbed out, and only then (issue #2002)',
    () => {
      requireBuiltCli();
      const distDir = join(repoRoot, 'dist');
      const entry = readFileSync(cliPath, 'utf-8');

      const dynamicMatch = /import\(["'](\.\/[^"']*program[^"']*)["']\)/.exec(entry);
      expect(dynamicMatch).not.toBeNull();
      const programChunk = (dynamicMatch as RegExpExecArray)[1] as string;

      // Keep the sandbox in tmpdir(), without node_modules: a new static import in the entry must
      // fail to resolve.
      const sandbox = mkdtempSync(join(tmpdir(), 'cdkd-version-fence-'));

      const staticSpecifiers = [...entry.matchAll(/^import\s[^\n]*from\s*["'](\.\/[^"']+)["']/gm)].map(
        (m) => m[1] as string
      );
      for (const spec of staticSpecifiers) {
        copyFileSync(join(distDir, spec), join(sandbox, spec.replace('./', '')));
      }
      copyFileSync(cliPath, join(sandbox, 'cli.js'));

      writeFileSync(
        join(sandbox, programChunk.replace('./', '')),
        "throw new Error('COMMAND_TREE_WAS_LOADED');\n"
      );

      // Without "type": "module" the sandbox fails to load on Node without ESM syntax detection.
      writeFileSync(join(sandbox, 'package.json'), '{"type":"module"}\n');

      const sandboxEntry = join(sandbox, 'cli.js');
      const { version } = JSON.parse(readFileSync(pkgPath, 'utf-8'));

      const out = execFileSync('node', [sandboxEntry, '--version'], {
        encoding: 'utf-8',
      }).trim();
      expect(out).toBe(version);

      let helpFailed = false;
      let helpOutput = '';
      try {
        execFileSync('node', [sandboxEntry, '--help'], { encoding: 'utf-8', stdio: 'pipe' });
      } catch (err) {
        helpFailed = true;
        helpOutput = String((err as { stderr?: string }).stderr ?? '');
      }
      expect(helpFailed).toBe(true);
      expect(helpOutput).toContain('COMMAND_TREE_WAS_LOADED');

      rmSync(sandbox, { recursive: true, force: true });
    },
    CLI_SPAWN_TIMEOUT_MS,
  );

  // Both Node compile-cache env vars are stripped: either would decide the answer on its own.
  it.skipIf(skipUnbuilt)(
    'enables the compile cache in the user cache dir before the command tree is imported',
    () => {
      requireBuiltCli();
      const distDir = join(repoRoot, 'dist');
      const entry = readFileSync(cliPath, 'utf-8');
      const programChunk = (
        /import\(["'](\.\/[^"']*program[^"']*)["']\)/.exec(entry) as RegExpExecArray
      )[1] as string;

      const sandbox = mkdtempSync(join(tmpdir(), 'cdkd-compile-cache-fence-'));
      try {
        for (const m of entry.matchAll(/^import\s[^\n]*from\s*["'](\.\/[^"']+)["']/gm)) {
          const spec = m[1] as string;
          copyFileSync(join(distDir, spec), join(sandbox, spec.replace('./', '')));
        }
        copyFileSync(cliPath, join(sandbox, 'cli.js'));
        writeFileSync(
          join(sandbox, programChunk.replace('./', '')),
          "import { getCompileCacheDir } from 'node:module';\n" +
            "console.log('CACHE_DIR=' + String(getCompileCacheDir()));\n" +
            'process.exit(0);\n'
        );
        writeFileSync(join(sandbox, 'package.json'), '{"type":"module"}\n');

        const cacheHome = join(sandbox, 'xdg-cache');
        // The stub exits at once, so a background delete of the old cache would be cut off.
        const staleVersion = join(cacheHome, 'cdkd', 'compile-cache', '0.0.1', 'v');
        mkdirSync(staleVersion, { recursive: true });
        const env: NodeJS.ProcessEnv = { ...process.env, XDG_CACHE_HOME: cacheHome };
        delete env['NODE_COMPILE_CACHE'];
        delete env['NODE_DISABLE_COMPILE_CACHE'];
        const out = execFileSync('node', [join(sandbox, 'cli.js'), '--help'], {
          encoding: 'utf-8',
          env,
        });
        const dir = /^CACHE_DIR=(.*)$/m.exec(out)?.[1];
        const builtVersion = (
          JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf-8')) as { version: string }
        ).version;
        expect(dir?.startsWith(join(cacheHome, 'cdkd', 'compile-cache', builtVersion) + sep)).toBe(
          true
        );
        expect(existsSync(join(cacheHome, 'cdkd', 'compile-cache', '0.0.1'))).toBe(false);
      } finally {
        rmSync(sandbox, { recursive: true, force: true });
      }
    },
    CLI_SPAWN_TIMEOUT_MS,
  );
});
