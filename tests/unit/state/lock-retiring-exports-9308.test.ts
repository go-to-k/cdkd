/**
 * go-to-k/cdkd#9308: a producer deploy that removes or changes an export names it in its lock
 * body before it scans consumers, and every later write of that body keeps it until the release.
 * Each writer of lock.json against each reader, through the real `LockManager`.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { LockManager } from '../../../src/state/lock-manager.js';
import { lockRetiresExport } from '../../../src/state/lock-manager/shared.js';
import type { LockInfo } from '../../../src/types/state.js';
import { LockError } from '../../../src/utils/error-handler.js';
import { FakeLockS3 as FakeS3, s3Status as status } from './_fake-lock-s3.js';

vi.mock('../../../src/utils/aws-region-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => fns };
  return { getLogger: () => fns };
});

const STACK = 'Producer9308';
const REGION = 'us-east-1';
const KEY = `cdkd/${STACK}/${REGION}/lock.json`;

async function held(s3 = new FakeS3()): Promise<{ s3: FakeS3; lm: LockManager }> {
  const lm = new LockManager(s3.client(), { bucket: 'b', prefix: 'cdkd' }, { disableRenewal: true });
  await lm.acquireLockWithRetry(STACK, REGION, 'producer@host:1', 'deploy');
  s3.calls.length = 0;
  return { s3, lm };
}

const heldLock = (lm: LockManager) => lm.heldLocks.get(KEY)!;

describe('a producer deploy names the exports it retires in its lock (#9308)', () => {
  it('writes them on the ETag it holds, keeping the acquisition it identifies', async () => {
    const { s3, lm } = await held();
    const before = s3.body(KEY)!;
    await lm.listRetiringExports(STACK, REGION, ['Shared']);
    expect(s3.calls).toEqual(['put ifMatch "1"']);
    expect(s3.body(KEY)).toMatchObject({
      owner: before.owner,
      timestamp: before.timestamp,
      operation: 'deploy',
      retiringExports: ['Shared'],
    });
  });

  it('makes no call for names already listed, and adds only the new ones', async () => {
    const { s3, lm } = await held();
    await lm.listRetiringExports(STACK, REGION, ['A']);
    await lm.listRetiringExports(STACK, REGION, ['A']);
    expect(s3.calls).toHaveLength(1);
    await lm.listRetiringExports(STACK, REGION, ['B', 'A']);
    expect(s3.calls).toHaveLength(2);
    expect(s3.body(KEY)!.retiringExports).toEqual(['A', 'B']);
  });

  it('a renewal after the write keeps the names', async () => {
    const { s3, lm } = await held();
    await lm.listRetiringExports(STACK, REGION, ['Shared']);
    const expiresAt = s3.body(KEY)!.expiresAt;
    const written = Date.now();
    while (Date.now() <= written) await new Promise((r) => setTimeout(r, 1));
    await lm.doRenewLock(heldLock(lm));
    expect(s3.body(KEY)!.expiresAt).toBeGreaterThan(expiresAt);
    expect(s3.body(KEY)!.retiringExports).toEqual(['Shared']);
  });

  it('waits for a renewal in flight and writes on the ETag it returned', async () => {
    const { s3, lm } = await held();
    const open = s3.hold();
    const lock = heldLock(lm);
    const renewal = (lm as unknown as { renewLock(h: typeof lock): Promise<void> }).renewLock(lock);
    const listing = lm.listRetiringExports(STACK, REGION, ['Shared']);
    await new Promise((r) => setTimeout(r, 5));
    expect(s3.calls).toEqual(['put ifMatch "1"']);
    open();
    await Promise.all([renewal, listing]);
    expect(s3.calls).toEqual(['put ifMatch "1"', 'put ifMatch "2"']);
    expect(s3.body(KEY)!.retiringExports).toEqual(['Shared']);
    expect(lock.lost).toBe(false);
  });

  it('lands every name of concurrent calls', async () => {
    const { s3, lm } = await held();
    await Promise.all([
      lm.listRetiringExports(STACK, REGION, ['A']),
      lm.listRetiringExports(STACK, REGION, ['B']),
    ]);
    expect([...s3.body(KEY)!.retiringExports!].sort()).toEqual(['A', 'B']);
  });

  it('refuses, writing nothing, when this process does not hold the lock', async () => {
    const s3 = new FakeS3();
    const lm = new LockManager(s3.client(), { bucket: 'b', prefix: 'cdkd' }, { disableRenewal: true });
    await expect(lm.listRetiringExports(STACK, REGION, ['Shared'])).rejects.toThrow(
      /does not hold that lock.*Re-run the deploy/s
    );
    expect(s3.calls).toEqual([]);
  });

  it('refuses once the lock was replaced, and stops treating it as held', async () => {
    const { s3, lm } = await held();
    s3.overwrite(KEY, { owner: 'other@host:2', timestamp: 1, expiresAt: Date.now() + 60_000 });
    const error = await lm.listRetiringExports(STACK, REGION, ['Shared']).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LockError);
    expect((error as Error).message).toMatch(/lost the lock/);
    expect(heldLock(lm).lost).toBe(true);
    expect(s3.body(KEY)!.retiringExports).toBeUndefined();
  });

  it('retries a transient failure once, as the next renewal would', async () => {
    const { s3, lm } = await held();
    s3.failPuts.push(status('InternalError', 500));
    await lm.listRetiringExports(STACK, REGION, ['Shared']);
    expect(s3.calls).toEqual(['put ifMatch "1"', 'put ifMatch "1"']);
    expect(s3.body(KEY)!.retiringExports).toEqual(['Shared']);
  });

  it('refuses when the write fails twice, so the caller scans nothing', async () => {
    const { s3, lm } = await held();
    s3.failPuts.push(status('InternalError', 500), status('SlowDown', 503));
    await expect(lm.listRetiringExports(STACK, REGION, ['Shared'])).rejects.toThrow(
      /the lock write failed.*Re-run the deploy/s
    );
    expect(s3.body(KEY)!.retiringExports).toBeUndefined();
    await lm.listRetiringExports(STACK, REGION, ['Shared']);
    expect(s3.body(KEY)!.retiringExports).toEqual(['Shared']);
  });

  it('refuses a lost lock even for names it listed before', async () => {
    const { s3, lm } = await held();
    await lm.listRetiringExports(STACK, REGION, ['Shared']);
    s3.overwrite(KEY, { owner: 'other@host:2', timestamp: 1, expiresAt: Date.now() + 60_000 });
    await lm.doRenewLock(heldLock(lm));
    expect(heldLock(lm).lost).toBe(true);
    s3.calls.length = 0;
    await expect(lm.listRetiringExports(STACK, REGION, ['Shared'])).rejects.toThrow(/lost the lock/);
    expect(s3.calls).toEqual([]);
  });

  it('names the cause, not a re-run, when the bucket returned no ETag for the lock', async () => {
    const s3 = new FakeS3();
    s3.omitEtag = true;
    const { lm } = await held(s3);
    await expect(lm.listRetiringExports(STACK, REGION, ['Shared'])).rejects.toThrow(
      /returned no ETag.*a state bucket that returns ETags/s
    );
    expect(s3.calls).toEqual([]);
  });

  it('keeps the names through a renewal whose PUT returned no ETag', async () => {
    const { s3, lm } = await held();
    await lm.listRetiringExports(STACK, REGION, ['Shared']);
    s3.omitEtag = true;
    await lm.doRenewLock(heldLock(lm));
    expect(s3.body(KEY)!.retiringExports).toEqual(['Shared']);
    expect(heldLock(lm).info.retiringExports).toEqual(['Shared']);
  });

  it('adopts its own write when S3 answers 412 for a PUT that landed', async () => {
    const { s3, lm } = await held();
    const lock = heldLock(lm);
    const put = lm.putLockObject.bind(lm);
    lm.putLockObject = async (key, info, condition) => {
      await put(key, info, condition);
      throw status('PreconditionFailed', 412);
    };
    await lm.listRetiringExports(STACK, REGION, ['Shared']);
    expect(lock.lost).toBe(false);
    expect(s3.body(KEY)!.retiringExports).toEqual(['Shared']);
  });

  it('refuses a write queued behind a renewal once the release started', async () => {
    const { s3, lm } = await held();
    const open = s3.hold();
    const lock = heldLock(lm);
    const renewal = (lm as unknown as { renewLock(h: typeof lock): Promise<void> }).renewLock(lock);
    const listing = lm.listRetiringExports(STACK, REGION, ['Shared']).catch((e: unknown) => e);
    const release = lm.releaseLock(STACK, REGION);
    open();
    await Promise.all([renewal, release]);
    expect(await listing).toBeInstanceOf(LockError);
    expect(s3.calls.filter((c) => c.startsWith('put'))).toHaveLength(1);
    expect(s3.body(KEY)).toBeUndefined();
  });

  it('does not retry once the release started during the first attempt', async () => {
    const { s3, lm } = await held();
    s3.failPuts.push(status('InternalError', 500));
    const open = s3.hold();
    const listing = lm.listRetiringExports(STACK, REGION, ['Shared']).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 2));
    const release = lm.releaseLock(STACK, REGION);
    open();
    await release;
    expect(await listing).toBeInstanceOf(LockError);
    expect(s3.calls.filter((c) => c.startsWith('put'))).toHaveLength(1);
    expect(s3.body(KEY)).toBeUndefined();
  });

  it('refuses after the release started', async () => {
    const { lm } = await held();
    const release = lm.releaseLock(STACK, REGION);
    await expect(lm.listRetiringExports(STACK, REGION, ['Shared'])).rejects.toThrow(LockError);
    await release;
  });

  it('a reader sees the names until the release deletes the body', async () => {
    const { s3, lm } = await held();
    await lm.listRetiringExports(STACK, REGION, ['Shared']);
    const reader = new LockManager(s3.client(), { bucket: 'b', prefix: 'cdkd' });
    const info = (await reader.getLockInfo(STACK, REGION))!;
    expect(lockRetiresExport(info, 'Shared')).toBe(true);
    expect(lockRetiresExport(info, 'Other')).toBe(false);
    await lm.releaseLock(STACK, REGION);
    expect(await reader.getLockInfo(STACK, REGION)).toBeNull();
  });

  it('a process taking over the expired lock writes a body without the names', async () => {
    const { s3, lm } = await held();
    await lm.listRetiringExports(STACK, REGION, ['Shared']);
    s3.overwrite(KEY, { ...s3.body(KEY)!, expiresAt: Date.now() - 1 });
    const next = new LockManager(s3.client(), { bucket: 'b', prefix: 'cdkd' }, { disableRenewal: true });
    expect(await next.acquireLock(STACK, REGION, 'next@host:3', 'deploy')).toBe(true);
    expect(s3.body(KEY)!.retiringExports).toBeUndefined();
  });
});

describe('lockRetiresExport reads every shape a lock body can carry (#9308)', () => {
  const base: LockInfo = { owner: 'o', timestamp: 0, expiresAt: Date.now() + 60_000 };
  it.each<[string, unknown, boolean]>([
    ['a body written before #9308', undefined, false],
    ['a list naming the export', ['X'], true],
    ['a list naming other exports', ['Y'], false],
    ['an empty list', [], false],
    ['a list holding a non-string', ['Y', 3], true],
    ['a string', 'X', true],
    ['null', null, true],
    ['an object', { X: true }, true],
  ])('%s', (_label, retiringExports, expected) => {
    const info = { ...base, ...(retiringExports !== undefined && { retiringExports }) } as LockInfo;
    expect(lockRetiresExport(info, 'X')).toBe(expected);
  });
});
