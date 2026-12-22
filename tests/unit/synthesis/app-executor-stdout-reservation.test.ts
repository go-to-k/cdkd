import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';

/**
 * Separate from app-executor.test.ts, which mocks the logger; only `node:child_process` may be
 * mocked here.
 */

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

import { spawn } from 'node:child_process';
import { AppExecutor } from '../../../src/synthesis/app-executor.js';
import {
  getLogger,
  releaseStdoutForPayload,
  reserveStdoutForPayload,
} from '../../../src/utils/logger.js';

const APP_STDERR_LINE = 'Bundling asset Lane2410Stack/Fn/Code/Stage...';

function createMockProcess(): ChildProcess & { _stdout: EventEmitter; _stderr: EventEmitter } {
  const proc = new EventEmitter() as ChildProcess & {
    _stdout: EventEmitter;
    _stderr: EventEmitter;
  };
  proc._stdout = new EventEmitter();
  proc._stderr = new EventEmitter();
  (proc as unknown as Record<string, unknown>).stdout = proc._stdout;
  (proc as unknown as Record<string, unknown>).stderr = proc._stderr;
  return proc;
}

interface Routed {
  toStdout: string[];
  toStderr: string[];
}

/**
 * Spy on `console`, not `process.stdout.write`: the routing under test is which method the logger
 * picks.
 */
async function runWithAppStderr(): Promise<Routed> {
  const toStdout: string[] = [];
  const toStderr: string[] = [];
  const spies = [
    vi.spyOn(console, 'log').mockImplementation((l: unknown) => void toStdout.push(String(l))),
    vi.spyOn(console, 'info').mockImplementation((l: unknown) => void toStdout.push(String(l))),
    vi.spyOn(console, 'debug').mockImplementation((l: unknown) => void toStdout.push(String(l))),
    vi.spyOn(console, 'warn').mockImplementation((l: unknown) => void toStderr.push(String(l))),
    vi.spyOn(console, 'error').mockImplementation((l: unknown) => void toStderr.push(String(l))),
  ];

  try {
    const mockProc = createMockProcess();
    vi.mocked(spawn).mockReturnValue(mockProc);

    const promise = new AppExecutor().execute({
      app: 'node bin/app.js',
      outputDir: '/tmp/cdk.out',
      context: {},
    });

    mockProc._stderr.emit('data', Buffer.from(`${APP_STDERR_LINE}\n`));
    mockProc.emit('close', 0);
    await promise;
  } finally {
    for (const spy of spies) spy.mockRestore();
  }

  return { toStdout, toStderr };
}

describe("AppExecutor's stderr re-emission follows the stdout reservation (issue #2410)", () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    releaseStdoutForPayload();
  });

  afterEach(() => {
    releaseStdoutForPayload();
    getLogger().setLevel('info');
  });

  it('re-emits the CDK app stderr to console.error while stdout is reserved', async () => {
    reserveStdoutForPayload();

    const { toStdout, toStderr } = await runWithAppStderr();

    expect(toStderr).toContain(APP_STDERR_LINE);
    expect(toStdout).not.toContain(APP_STDERR_LINE);
  });

  it('re-emits it to console.info when nothing is reserved (unchanged default)', async () => {
    const { toStdout, toStderr } = await runWithAppStderr();

    expect(toStdout).toContain(APP_STDERR_LINE);
    expect(toStderr).not.toContain(APP_STDERR_LINE);
  });
});
