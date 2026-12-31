/**
 * go-to-k/cdkd#7409: `cdkd diff` reads each record once per run. The
 * resolver's heal of an unjudged nested row reads the child's state, and the
 * `--recursive` walk loads the same child; one GET serves both.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  withReadOnceStateReads,
  withReadOnceStateScan,
} from '../../../src/cli/commands/diff-recursive/read-once-backend.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

class FakeBackend {
  readonly calls: unknown[] = [];
  private failNext = false;
  failOnce(): void {
    this.failNext = true;
  }
  async getState(stackName: string, region: string, options?: { readOnly?: boolean }) {
    this.calls.push([stackName, region, options]);
    if (this.failNext) {
      this.failNext = false;
      throw new Error('throttled');
    }
    return { state: { stackName, resources: {} }, etag: 'e' };
  }
  readonly listings: string[] = [];
  async listStacks(namePrefix = '') {
    this.listings.push(namePrefix);
    if (this.failNext) {
      this.failNext = false;
      throw new Error('throttled');
    }
    return [{ stackName: 'P', region: 'us-east-1' }];
  }
  bucketName(): string {
    // A method reading the instance: the view must call it on the backend.
    return `bucket-of-${this.calls.length}`;
  }
}

describe('withReadOnceStateReads (go-to-k/cdkd#7409)', () => {
  it('answers a read-only record once, handing each caller its own copy', async () => {
    const fake = new FakeBackend();
    const view = withReadOnceStateReads(fake as unknown as S3StateBackend);
    const a = await view.getState('S~Child', 'us-east-1', { readOnly: true });
    const b = await view.getState('S~Child', 'us-east-1', { readOnly: true });
    expect(fake.calls).toHaveLength(1);
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    expect(a!.state).not.toBe(b!.state);
  });

  it('passes a read that may write through, and does not cache a failed read', async () => {
    const fake = new FakeBackend();
    const view = withReadOnceStateReads(fake as unknown as S3StateBackend);
    await view.getState('S', 'us-east-1');
    await view.getState('S', 'us-east-1');
    expect(fake.calls).toHaveLength(2);
    fake.failOnce();
    await expect(view.getState('P', 'us-east-1', { readOnly: true })).rejects.toThrow('throttled');
    await view.getState('P', 'us-east-1', { readOnly: true });
    expect(fake.calls).toHaveLength(4);
  });

  it('lists the bucket once for every import, handing each caller its own copy', async () => {
    const fake = new FakeBackend();
    const view = withReadOnceStateScan(fake as unknown as S3StateBackend);
    const [a, b] = await Promise.all([view.listStacks(), view.listStacks()]);
    const c = await view.listStacks();
    expect(fake.listings).toEqual(['']);
    a!.length = 0;
    expect(b).toEqual([{ stackName: 'P', region: 'us-east-1' }]);
    expect(c).toEqual(b);
  });

  it('does not cache a failed listing, and passes a prefixed one through', async () => {
    const fake = new FakeBackend();
    const view = withReadOnceStateScan(fake as unknown as S3StateBackend);
    fake.failOnce();
    await expect(view.listStacks()).rejects.toThrow('throttled');
    await expect(view.listStacks()).resolves.toHaveLength(1);
    await view.listStacks('P~');
    await view.listStacks('P~');
    expect(fake.listings).toEqual(['', '', 'P~', 'P~']);
  });

  it('asks again while a legacy record is listed without its region', async () => {
    const listStacks = vi
      .fn()
      .mockResolvedValueOnce([{ stackName: 'Old', region: undefined }])
      .mockResolvedValue([{ stackName: 'Old', region: 'eu-west-1' }]);
    const view = withReadOnceStateScan({ listStacks } as unknown as S3StateBackend);
    await view.listStacks();
    expect(await view.listStacks()).toEqual([{ stackName: 'Old', region: 'eu-west-1' }]);
    await view.listStacks();
    expect(listStacks).toHaveBeenCalledTimes(2);
  });

  it('leaves the listing fresh in the view a deploy uses', async () => {
    const fake = new FakeBackend();
    const view = withReadOnceStateReads(fake as unknown as S3StateBackend);
    await view.listStacks();
    await view.listStacks();
    expect(fake.listings).toEqual(['', '']);
  });

  it('keeps every other member bound to the backend', () => {
    const fake = new FakeBackend();
    const view = withReadOnceStateReads(fake as unknown as S3StateBackend) as unknown as FakeBackend;
    expect(view.bucketName()).toBe('bucket-of-0');
  });
});
