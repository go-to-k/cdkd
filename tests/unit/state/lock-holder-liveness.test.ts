import { describe, expect, it, vi } from 'vite-plus/test';
import { spawnSync } from 'node:child_process';
import { hostname } from 'node:os';
import { lockHolderLiveness } from '../../../src/state/lock-holder-liveness.js';
import { buildLockContentionMessage } from '../../../src/state/lock-contention-message.js';
import { warnOnLiveForeignLock } from '../../../src/cli/commands/state/setup.js';
import { LockManager } from '../../../src/state/lock-manager.js';
import type { S3Client } from '@aws-sdk/client-s3';

function exitedPid(): number {
  const { pid } = spawnSync(process.execPath, ['-e', '']);
  if (pid === undefined) throw new Error('child did not start');
  return pid;
}

const host = hostname();

describe('lockHolderLiveness', () => {
  it('checks a holder on this machine, and only there', { timeout: 15_000 }, () => {
    const dead = exitedPid();
    expect(lockHolderLiveness(`u@${host}:${process.pid}`)).toEqual({
      state: 'running',
      pid: process.pid,
    });
    expect(lockHolderLiveness(`u@${host}:${dead}`)).toEqual({ state: 'gone', pid: dead });
    // The default owner's user is $USER, which may itself hold an '@'.
    expect(lockHolderLiveness(`a@b@${host}:${dead}`)).toEqual({ state: 'gone', pid: dead });
    for (const owner of [
      `u@not-${host}:${dead}`,
      `u@${host}x:${dead}`,
      `cdkd:${dead}`,
      `${host}:${dead}`,
      `u@${host}:`,
      `u@${host}:0`,
      `u@${host}:-1`,
      `u@${host}:01`,
      `u@${host}:1.5`,
      `u@${host}: ${dead}`,
      `u@${host}:99999999999`,
      `u@${host}:4294967296`,
      '',
      12345,
      undefined,
      null,
    ]) {
      expect(lockHolderLiveness(owner), String(owner)).toEqual({ state: 'unknown' });
    }
  });
});

describe('lockHolderLiveness probe errors', () => {
  it('reads EPERM as running and any other probe error as unknown', () => {
    for (const [code, expected] of [
      ['EPERM', { state: 'running', pid: 4242 }],
      ['EINVAL', { state: 'unknown' }],
      [undefined, { state: 'unknown' }],
    ] as const) {
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('probe'), { code });
      });
      try {
        expect(lockHolderLiveness(`u@${host}:4242`), String(code)).toEqual(expected);
        expect(kill).toHaveBeenCalledWith(4242, 0);
      } finally {
        kill.mockRestore();
      }
    }
  });
});

describe('every holder-liveness claim agrees with lockHolderLiveness', () => {
  function lockManagerWith(owner: string): LockManager {
    return {
      getLockInfo: vi.fn().mockResolvedValue({ owner, expiresAt: Date.now() + 60_000 }),
    } as unknown as LockManager;
  }
  async function contention(owner: string): Promise<string> {
    return buildLockContentionMessage({
      lockManager: lockManagerWith(owner),
      stackName: 'MyStack',
      region: 'us-east-1',
    });
  }
  async function orphanWarning(owner: string): Promise<string> {
    const warn = vi.fn();
    await warnOnLiveForeignLock(lockManagerWith(owner), 'MyStack', 'us-east-1', {
      warn,
    } as never);
    return warn.mock.calls.map((c) => String(c[0])).join('\n');
  }

  async function retryExhaustion(owner: string): Promise<string> {
    const manager = new LockManager({ send: vi.fn() } as unknown as S3Client, {
      bucket: 'b',
      prefix: 'cdkd',
    });
    vi.spyOn(manager, 'acquireLock').mockResolvedValue(false);
    vi.spyOn(manager, 'getLockInfo').mockResolvedValue({
      owner,
      timestamp: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    return manager.acquireLockWithRetry('MyStack', 'us-east-1', undefined, 'deploy', 0, 0).then(
      () => {
        throw new Error('expected acquireLockWithRetry to throw');
      },
      (error: Error) => error.message
    );
  }

  it('says running, gone or neither exactly as the probe does', { timeout: 15_000 }, async () => {
    const dead = exitedPid();
    const cases = [
      { owner: `u@${host}:${process.pid}`, state: 'running' },
      { owner: `u@${host}:${dead}`, state: 'gone' },
      { owner: `u@elsewhere-${host}:${dead}`, state: 'unknown' },
      { owner: `cdkd:${dead}`, state: 'unknown' },
    ] as const;
    for (const { owner, state } of cases) {
      expect(lockHolderLiveness(owner).state, owner).toBe(state);
      const claims = [await contention(owner), await orphanWarning(owner)];
      for (const message of [...claims, await retryExhaustion(owner)]) {
        expect(
          message.includes(`No process ${dead} is running on this machine`),
          `${owner}: ${message}`
        ).toBe(state === 'gone');
      }
      for (const message of claims) {
        expect(message.includes('That process is still running'), `${owner}: ${message}`).toBe(
          state === 'running'
        );
      }
    }
    expect(await contention(`u@${host}:${dead}`)).toMatch(
      /probably killed or crashed\. If no other cdkd process is working on the stack, run: cdkd force-unlock MyStack --stack-region us-east-1$/
    );
    for (const owner of [`u@${host}:${process.pid}`, `u@${host}:${dead}`, `u@x-${host}:${dead}`]) {
      const message = await buildLockContentionMessage({
        lockManager: lockManagerWith(owner),
        stackName: '--all',
        region: 'us-east-1',
      });
      expect(message, owner).toContain('No recovery command can be shown');
      expect(message, owner).toMatch(/[.—] No recovery command can be shown/);
      expect(message, owner).not.toMatch(/(certain it is gone|working on the stack)\. No recovery/);
    }
    expect(await contention(`u@elsewhere-${host}:${dead}`)).toContain(
      'If that run is still working, wait for it to finish. Only if you are certain it is gone, run: cdkd force-unlock'
    );
  });
});
