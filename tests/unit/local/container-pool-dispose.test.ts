import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  createContainerPool,
  type ContainerSpec,
} from '../../../src/local/container-pool.js';
import type { ResolvedZipLambda } from '../../../src/local/lambda-resolver.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';

const mocks = vi.hoisted(() => {
  return {
    runDetached: vi.fn(async (_args: unknown): Promise<string> => {
      return `cid-${Math.floor(Math.random() * 1_000_000)}`;
    }),
    removeContainer: vi.fn(async (_id: string): Promise<void> => undefined),
    pickFreePort: vi.fn(async (): Promise<number> => 18000 + Math.floor(Math.random() * 1000)),
    streamLogs: vi.fn((_id: string) => () => undefined),
  };
});

vi.mock('../../../src/local/docker-runner.js', () => mocks);

vi.mock('../../../src/local/rie-client.js', () => ({
  waitForRieReady: vi.fn(async (): Promise<void> => undefined),
}));

function fakeSpec(logicalId: string): ContainerSpec {
  return {
    kind: 'zip',
    lambda: {
      kind: 'zip',
      stack: {} as unknown as StackInfo,
      logicalId,
      resource: {} as never,
      runtime: 'nodejs20.x',
      handler: 'index.handler',
      memoryMb: 128,
      timeoutSec: 3,
      codePath: '/tmp/code',
      layers: [],
      architecture: 'x86_64',
    } as ResolvedZipLambda,
    codeDir: '/tmp/code',
    platform: 'linux/amd64',
    env: {},
    containerHost: '127.0.0.1',
  };
}

describe('ContainerPool dispose() in-flight handling', () => {
  beforeEach(() => {
    mocks.runDetached.mockClear();
    mocks.removeContainer.mockClear();
    mocks.pickFreePort.mockClear();
    mocks.streamLogs.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits for the in-flight handle to release before tearing down the container', async () => {
    const specs = new Map([['L', fakeSpec('L')]]);
    const pool = createContainerPool(specs, { perLambdaConcurrency: 1, streamLogs: false });

    const handle = await pool.acquire('L');
    expect(mocks.runDetached).toHaveBeenCalledTimes(1);
    expect(mocks.removeContainer).not.toHaveBeenCalled();

    let disposeResolved = false;
    const disposePromise = pool.dispose().then(() => {
      disposeResolved = true;
    });

    await new Promise((r) => setImmediate(r));
    expect(disposeResolved).toBe(false);
    expect(mocks.removeContainer).not.toHaveBeenCalled();

    pool.release(handle);
    await disposePromise;
    expect(disposeResolved).toBe(true);
    expect(mocks.removeContainer).toHaveBeenCalledTimes(1);
  });

  it('release() after dispose() does not corrupt entries / re-arm the idle timer', async () => {
    const specs = new Map([['L', fakeSpec('L')]]);
    const pool = createContainerPool(specs, { perLambdaConcurrency: 1, streamLogs: false });

    const handle = await pool.acquire('L');

    // Lets dispose() start waiting before release().
    const disposePromise = pool.dispose();
    await new Promise((r) => setImmediate(r));

    pool.release(handle);
    await disposePromise;

    expect(() => pool.release(handle)).not.toThrow();
    expect(mocks.removeContainer).toHaveBeenCalledTimes(1);
  });

  it('idempotent: dispose() called twice is a no-op on the second call', async () => {
    const specs = new Map([['L', fakeSpec('L')]]);
    const pool = createContainerPool(specs, { perLambdaConcurrency: 1, streamLogs: false });
    const handle = await pool.acquire('L');
    pool.release(handle);
    await pool.dispose();
    expect(mocks.removeContainer).toHaveBeenCalledTimes(1);
    await pool.dispose();
    expect(mocks.removeContainer).toHaveBeenCalledTimes(1);
  });

  it('handles dispose() with no in-flight handles cleanly (warm-only path)', async () => {
    const specs = new Map([['L', fakeSpec('L')]]);
    const pool = createContainerPool(specs, { perLambdaConcurrency: 1, streamLogs: false });
    const handle = await pool.acquire('L');
    pool.release(handle);
    await pool.dispose();
    expect(mocks.removeContainer).toHaveBeenCalledTimes(1);
  });
});
