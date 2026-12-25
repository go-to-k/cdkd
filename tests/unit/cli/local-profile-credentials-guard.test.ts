/**
 * The credentials file's lifetime, in a real process: `cdkd local invoke`, `invoke-agentcore` and
 * `start-api` write it long before they install their own SIGINT / SIGTERM handler, and Node's
 * default signal exit runs no `finally`. Only a child process shows that default exit.
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vite-plus/test';

import { writeProfileCredentialsFile } from '../../../src/cli/commands/local-profile-credentials-file.js';
import { isolatedChildEnv, writeSourceLoaderHooks } from '../source-loader-hooks.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SRC_DIR = join(REPO_ROOT, 'src');
const SPAWN_TIMEOUT_MS = 30_000;

const scratchDirs: string[] = [];
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    // One case makes the child's TMPDIR read-only.
    if (existsSync(join(dir, 'tmp'))) chmodSync(join(dir, 'tmp'), 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});

/** `body` runs after the write, with `file` (the handle) and `tmp` (the child's TMPDIR) in scope. */
function runChild(body: string): {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  tmp: string;
} {
  const dir = mkdtempSync(join(tmpdir(), 'cdkd-creds-guard-'));
  scratchDirs.push(dir);
  const tmp = join(dir, 'tmp');
  mkdirSync(tmp, { mode: 0o700 });
  const hooks = writeSourceLoaderHooks(dir);
  const script = join(dir, 'child.ts');
  const writer = pathToFileURL(join(SRC_DIR, 'cli/commands/local-profile-credentials-file.ts'));
  writeFileSync(
    script,
    `
import { chmodSync, existsSync } from 'node:fs';
import { writeProfileCredentialsFile } from ${JSON.stringify(writer.href)};
const tmp = ${JSON.stringify(tmp)};
async function main() {
  const file = await writeProfileCredentialsFile('guard-probe', {
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'test-secret-not-real',
  });
  console.log('written ' + file.hostPath);
  ${body}
}
main().catch((error) => {
  console.error('Fatal error:', error.message);
  process.exit(1);
});
`
  );
  const proc = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', '--import', pathToFileURL(hooks).href, script],
    {
      encoding: 'utf8',
      cwd: REPO_ROOT,
      timeout: SPAWN_TIMEOUT_MS,
      env: { ...isolatedChildEnv(), TMPDIR: tmp },
    }
  );
  return {
    status: proc.status,
    signal: proc.signal,
    stdout: proc.stdout ?? '',
    stderr: proc.stderr ?? '',
    tmp,
  };
}

function writtenPath(stdout: string): string {
  const match = /written (\S+)/.exec(stdout);
  if (!match) throw new Error(`the child never wrote the file; stdout:\n${stdout}`);
  return match[1]!;
}

const STAY_ALIVE = 'await new Promise((r) => setTimeout(r, 20_000));';

describe('the profile credentials file is removed on every exit (signal in the pre-handler window)', () => {
  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)(
    'a %s before the command installs its handler removes the file and exits %i',
    (signal, code) => {
      const result = runChild(`process.kill(process.pid, '${signal}'); ${STAY_ALIVE}`);
      const context = `status ${String(result.status)}, signal ${String(result.signal)}, stderr:\n${result.stderr}`;
      const hostPath = writtenPath(result.stdout);
      // Before the fix: no listener, so Node's default disposition killed the child and the
      // file stayed.
      expect(existsSync(hostPath), `the credentials file survived; ${context}`).toBe(false);
      expect(readdirSync(result.tmp), context).toEqual([]);
      expect(result.status, context).toBe(code);
    },
    SPAWN_TIMEOUT_MS + 5_000
  );

  it('defers the exit to a handler the command already owns, but removes the file first', () => {
    const result = runChild(`
  process.on('SIGINT', () => {
    console.log('gone=' + !existsSync(file.hostPath));
    setTimeout(() => process.exit(9), 50);
  });
  process.kill(process.pid, 'SIGINT');
  ${STAY_ALIVE}`);
    const context = `status ${String(result.status)}, stderr:\n${result.stderr}`;
    expect(result.stdout, context).toContain('gone=true');
    expect(result.status, 'the guard exited instead of the command handler').toBe(9);
    expect(readdirSync(result.tmp), context).toEqual([]);
  });
});

describe('the profile credentials file is removed on an error exit (start-api startup failure)', () => {
  it('a startup error that reaches the CLI error handler (process.exit(1)) removes the file', () => {
    // start-api's teardown runs only from its signal handler: an ECR pull or docker build error
    // after the write ends in the CLI's `process.exit(1)`.
    const result = runChild(`throw new Error('docker build failed');`);
    const context = `status ${String(result.status)}, stderr:\n${result.stderr}`;
    const hostPath = writtenPath(result.stdout);
    expect(result.stderr).toContain('docker build failed');
    expect(result.status, context).toBe(1);
    expect(existsSync(hostPath), `the credentials file survived; ${context}`).toBe(false);
    expect(readdirSync(result.tmp), context).toEqual([]);
  });

  it('an uncaught exception removes the file', () => {
    const result = runChild(`setImmediate(() => { throw new Error('uncaught'); }); ${STAY_ALIVE}`);
    const context = `status ${String(result.status)}, stderr:\n${result.stderr}`;
    expect(result.status, context).not.toBe(0);
    expect(readdirSync(result.tmp), context).toEqual([]);
  });

  it('names the path on stderr when the exit-time removal fails', () => {
    const result = runChild(`chmodSync(tmp, 0o500); process.exit(1);`);
    const hostPath = writtenPath(result.stdout);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(hostPath);
    expect(result.stderr).toContain('NOT removed');
  });
});

describe('dispose and release take the guard down', () => {
  it('after dispose, no listener is left: a signal takes Node’s default exit', () => {
    const result = runChild(`await file.dispose(); process.kill(process.pid, 'SIGINT'); ${STAY_ALIVE}`);
    expect(result.signal, `stdout:\n${result.stdout}`).toBe('SIGINT');
    expect(readdirSync(result.tmp)).toEqual([]);
  });

  it('a released file outlives the process (the detached task record owns it)', () => {
    const result = runChild(`file.release(); process.exit(0);`);
    const hostPath = writtenPath(result.stdout);
    expect(result.status).toBe(0);
    expect(readFileSync(hostPath, 'utf8')).toContain('[guard-probe]');
  });

  it('in-process: the guard listeners are added at write and removed at dispose', async () => {
    const before = {
      exit: process.listenerCount('exit'),
      sigint: process.listenerCount('SIGINT'),
      sigterm: process.listenerCount('SIGTERM'),
    };
    const file = await writeProfileCredentialsFile('listener-probe', {
      accessKeyId: 'A',
      secretAccessKey: 'B',
    });
    expect(process.listenerCount('exit')).toBe(before.exit + 1);
    expect(process.listenerCount('SIGINT')).toBe(before.sigint + 1);
    expect(process.listenerCount('SIGTERM')).toBe(before.sigterm + 1);
    await file.dispose();
    expect(process.listenerCount('exit')).toBe(before.exit);
    expect(process.listenerCount('SIGINT')).toBe(before.sigint);
    expect(process.listenerCount('SIGTERM')).toBe(before.sigterm);
    expect(existsSync(file.hostPath)).toBe(false);
  });
});

describe('population: every writer of the credentials INI goes through the guarded writer', () => {
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts'))
      .map((f) => join(dir, f));
  }

  it('the INI key is rendered by one module, and that module arms the guard before the write', () => {
    const writers = sourceFiles(SRC_DIR).filter((f) =>
      readFileSync(f, 'utf8').includes('aws_secret_access_key =')
    );
    expect(writers.map((f) => f.slice(SRC_DIR.length + 1))).toEqual([
      'cli/commands/local-profile-credentials-file.ts',
    ]);
    const source = readFileSync(writers[0]!, 'utf8');
    const arm = source.indexOf('armRemovalGuard(dir, hostPath)');
    const write = source.indexOf('await writeFile(hostPath');
    expect(arm, 'the writer no longer arms the guard').toBeGreaterThan(-1);
    expect(arm, 'the guard is armed after the write').toBeLessThan(write);
  });

  it('every command that writes the file calls the one exported (guarded) writer', () => {
    const callers = sourceFiles(SRC_DIR).filter((f) =>
      /writeProfileCredentialsFile\(/.test(readFileSync(f, 'utf8'))
    );
    const names = callers.map((f) => f.slice(SRC_DIR.length + 1)).sort();
    for (const expected of [
      'cli/commands/local-invoke/command.ts',
      'cli/commands/local-invoke-agentcore/command.ts',
      'cli/commands/local-start-api/command.ts',
      'cli/commands/local-run-task/credentials.ts',
    ]) {
      expect(names, `${expected} dropped out of the population`).toContain(expected);
    }
  });
});
