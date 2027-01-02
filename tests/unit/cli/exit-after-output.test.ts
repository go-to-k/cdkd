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
        const { exitAfterOutput, exitWaitsForOutput } = await load();
        const streams = [pipe(out), pipe(err)];
        const exit = vi.fn() as unknown as (code: number) => never;
        void exitAfterOutput(code, streams as never, exit);
        const pending = streams.filter((s) => s.writableLength > 0);
        for (const stream of pending) {
          await settle();
          expect(exit).not.toHaveBeenCalled();
          expect(exitWaitsForOutput()).toBe(true);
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

/**
 * Runs `body` as a command's action in a child whose stdout and stderr are read late, or whose
 * `closed` stream is never read and closed by its reader.
 */
function runAction(
  body: string,
  { wrap = 'withErrorHandling', closed }: { wrap?: string; closed?: 'stdout' | 'stderr' } = {}
) {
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
runCli(${wrap}(async () => {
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
      for (const name of ['stdout', 'stderr'] as const) {
        if (name === closed) child[name].destroy();
        else child[name].on('data', (d: Buffer) => (size[name] += d.length));
      }
    }, 1_000);
    child.on('close', (status) => done({ status, ...size }));
  });
}

const BYTES = 600_000;
const WRITE_BOTH = `process.stdout.write('o'.repeat(${BYTES}));
process.stderr.write('e'.repeat(${BYTES}));`;

describe('a command that fails after writing more than a pipe holds', () => {
  for (const exitCode of [1, 2, 3]) {
    it(`delivers all of stdout and stderr, then exits ${exitCode}`, async () => {
      const result = await runAction(`${WRITE_BOTH}\nthrow fail(${exitCode});`);
      expect(result).toEqual({ status: exitCode, stdout: BYTES, stderr: BYTES });
    }, TIMEOUT_MS);

    for (const closed of ['stdout', 'stderr'] as const) {
      it(`exits ${exitCode} and delivers the other stream when the reader of ${closed} leaves`, async () => {
        const result = await runAction(`${WRITE_BOTH}\nthrow fail(${exitCode});`, { closed });
        expect(result).toEqual({ status: exitCode, stdout: BYTES, stderr: BYTES, [closed]: 0 });
      }, TIMEOUT_MS);
    }
  }

  for (const [name, error, status] of [
    ['a fatal error', `new Error('boom')`, 1],
    [
      'a usage error',
      `Object.assign(new Error('bad flag'), { code: 'cdkd.invalidArgument', exitCode: 2 })`,
      2,
    ],
  ] as const) {
    it(`delivers all output before ${name} outside a command's wrapper`, async () => {
      const result = await runAction(`${WRITE_BOTH}\nthrow ${error};`, { wrap: '' });
      expect(result.status).toBe(status);
      expect(result.stdout).toBe(BYTES);
      expect(result.stderr).toBeGreaterThan(BYTES);
    }, TIMEOUT_MS);
  }
});

describe('a reader that leaves while the command runs', () => {
  const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  const stream = { on: (_: string, listener: (e: Error) => void) => listener(epipe) };
  const before = process.exitCode;
  afterEach(() => {
    process.exitCode = before;
  });

  for (const set of [undefined, 0, 1, 70]) {
    it(`exits ${set ?? 0} when process.exitCode is ${set}`, () => {
      process.exitCode = set;
      const exit = vi.fn();
      installPipeCloseHandler([stream] as never, exit as never);
      expect(exit.mock.calls).toEqual([[set ?? 0]]);
    });
  }
});
