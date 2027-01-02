import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { installPipeCloseHandler } from '../../../src/cli/pipe-close-handler.js';
import { isolatedChildEnv, writeSourceLoaderHooks } from '../source-loader-hooks.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const TIMEOUT_MS = 35_000;

const scratchDirs: string[] = [];
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.resetModules();
});

/** A stream whose writes complete only when `drain()` is called, like a pipe nobody reads yet. */
function pipe(pendingBytes: number, destroyed = false) {
  const callbacks: (() => void)[] = [];
  return {
    writableLength: pendingBytes,
    destroyed,
    write: vi.fn((_text: string, done: () => void) => {
      callbacks.push(done);
      return false;
    }),
    drain: () => callbacks.splice(0).forEach((done) => done()),
  };
}

const settle = () => new Promise((done) => setTimeout(done, 5));

async function load() {
  vi.resetModules();
  return import('../../../src/utils/exit-after-output.js');
}

describe('exitAfterOutput', () => {
  for (const code of [0, 1, 2, 130]) {
    for (const [out, err] of [
      [0, 0],
      [1, 0],
      [0, 1],
      [70_000, 70_000],
    ] as const) {
      it(`exits ${code} once ${out} + ${err} pending bytes are written`, async () => {
        const { exitAfterOutput, exitCodeWaitingForOutput } = await load();
        const streams = [pipe(out), pipe(err)];
        const exit = vi.fn() as unknown as (code: number) => never;
        void exitAfterOutput(code, streams as never, exit);
        const pending = streams.filter((s) => s.writableLength > 0);
        for (const stream of pending) {
          await settle();
          expect(exit).not.toHaveBeenCalled();
          expect(exitCodeWaitingForOutput()).toBe(code);
          stream.drain();
        }
        await settle();
        expect(vi.mocked(exit).mock.calls).toEqual([[code]]);
      });
    }
  }

  it('does not wait for a stream that is already destroyed', async () => {
    const { exitAfterOutput } = await load();
    const exit = vi.fn() as unknown as (code: number) => never;
    void exitAfterOutput(1, [pipe(10, true)] as never, exit);
    expect(exit).toHaveBeenCalledWith(1);
  });
});

/** Runs `body` as a command's action in a child whose stdout and stderr are read late. */
function runAction(body: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cdkd-exit-output-'));
  scratchDirs.push(dir);
  const script = join(dir, 'child.ts');
  const url = (path: string) => JSON.stringify(pathToFileURL(join(REPO_ROOT, path)).href);
  writeFileSync(
    script,
    `import { withErrorHandling, CdkdError } from ${url('src/utils/error-handler.ts')};
import { installPipeCloseHandler } from ${url('src/cli/pipe-close-handler.ts')};
import { runCli } from ${url('src/cli/run-cli.ts')};
installPipeCloseHandler();
const fail = (exitCode) => Object.assign(new CdkdError('failed', 'X'), { exitCode, silent: true });
runCli(withErrorHandling(async () => {
${body}
}));
`
  );
  const child = spawn(
    process.execPath,
    [
      '--experimental-strip-types',
      '--no-warnings',
      '--import',
      pathToFileURL(writeSourceLoaderHooks(dir)).href,
      script,
    ],
    { cwd: REPO_ROOT, env: isolatedChildEnv(), stdio: ['ignore', 'pipe', 'pipe'] }
  );
  return new Promise<{ status: number | null; stdout: number; stderr: number }>((done) => {
    const size = { stdout: 0, stderr: 0 };
    setTimeout(() => {
      child.stdout.on('data', (d: Buffer) => (size.stdout += d.length));
      child.stderr.on('data', (d: Buffer) => (size.stderr += d.length));
    }, 1_000);
    child.on('close', (status) => done({ status, ...size }));
  });
}

describe('a command that fails after writing more than a pipe holds', () => {
  const BYTES = 600_000;
  for (const exitCode of [1, 2, 3]) {
    it(`delivers all of stdout and stderr, then exits ${exitCode}`, async () => {
      const result = await runAction(
        `process.stdout.write('o'.repeat(${BYTES}));
process.stderr.write('e'.repeat(${BYTES}));
throw fail(${exitCode});`
      );
      expect(result).toEqual({ status: exitCode, stdout: BYTES, stderr: BYTES });
    }, TIMEOUT_MS);
  }
});

describe('a reader that leaves while the last output is pending', () => {
  const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  const stream = { on: (_: string, listener: (e: Error) => void) => listener(epipe) };

  it('ends the run with the code of the failed command', async () => {
    const { exitAfterOutput } = await load();
    const { installPipeCloseHandler: install } = await import(
      '../../../src/cli/pipe-close-handler.js'
    );
    void exitAfterOutput(1, [pipe(10)] as never, vi.fn() as never);
    const exit = vi.fn();
    install([stream] as never, exit as never);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('exits 0 when no exit was waiting', () => {
    const exit = vi.fn();
    installPipeCloseHandler([stream] as never, exit as never);
    expect(exit).toHaveBeenCalledWith(0);
  });
});
