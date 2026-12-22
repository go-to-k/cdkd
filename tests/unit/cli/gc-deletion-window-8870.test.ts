/**
 * go-to-k/cdkd#8870: `withDeletionWindow`, the bracket `cdkd gc` and `cdkd bootstrap --destroy`
 * put around their asset deletion. The fake marker honours S3's conditional writes.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { withDeletionWindow } from '../../../src/cli/commands/gc/deletion-window.js';
import { GC_HEARTBEAT_INTERVAL_MS, GC_MARKER_TTL_MS } from '../../../src/state/gc-marker.js';
import type { ListedStateObject } from '../../../src/cli/commands/state-file-keys.js';

const STATE = 'cdkd/App/us-east-1/state.json';
const LOCK = 'cdkd/App/us-east-1/lock.json';

let marker: { meta: Record<string, string>; etag: string } | null;
let etags: number;
let listing: ListedStateObject[];
let clock: number;
let failPut: Error | undefined;
let sneakBeforePut: boolean;
const calls: string[] = [];
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

const send = vi.fn(async (cmd: unknown) => {
  if (cmd instanceof HeadObjectCommand) {
    calls.push('head');
    if (marker === null) {
      throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
    }
    return { ETag: marker.etag, LastModified: new Date(clock), Metadata: marker.meta };
  }
  if (cmd instanceof PutObjectCommand) {
    const { IfMatch, IfNoneMatch, Metadata } = cmd.input;
    calls.push(`put:${Metadata?.['cdkd-gc-state']}`);
    if (failPut) throw failPut;
    if (sneakBeforePut) {
      sneakBeforePut = false;
      marker = { meta: { 'cdkd-gc-state': 'running' }, etag: '"sneak"' };
    }
    const ok = IfNoneMatch === '*' ? marker === null : marker !== null && IfMatch === marker.etag;
    if (!ok) {
      throw Object.assign(new Error('PreconditionFailed'), {
        name: 'PreconditionFailed',
        $metadata: { httpStatusCode: 412 },
      });
    }
    marker = { meta: { ...Metadata }, etag: `"m${++etags}"` };
    return { ETag: marker.etag };
  }
  throw new Error('unexpected command');
});

const backend = {
  ensureClientForBucket: async () => undefined,
  ownerParam: async () => ({}),
  s3Client: { send },
  config: { bucket: 'b', prefix: 'cdkd' },
  listRawObjects: vi.fn(async () => {
    calls.push('list');
    return listing;
  }),
} as never;

const run = (fn: () => Promise<void> = async () => void calls.push('delete'), scan = true) =>
  withDeletionWindow(
    {
      backend,
      region: 'us-east-1',
      scanListing: scan ? [{ key: STATE, etag: '"s1"' }] : undefined,
      command: 'cdkd gc',
      logger,
      now: () => clock,
    },
    async () => fn()
  );

beforeEach(() => {
  marker = null;
  etags = 0;
  clock = 1_000_000;
  failPut = undefined;
  sneakBeforePut = false;
  listing = [{ key: STATE, etag: '"s1"' }];
  calls.length = 0;
});

describe('withDeletionWindow', () => {
  it('writes running, re-lists, deletes, then writes done over its own running', async () => {
    await run();
    expect(calls).toEqual(['head', 'put:running', 'list', 'delete', 'put:done']);
    const puts = send.mock.calls.map((c) => c[0]).filter((c) => c instanceof PutObjectCommand);
    expect(puts[0]!.input.IfNoneMatch).toBe('*');
    expect(puts[1]!.input.IfMatch).toBe('"m1"');
    expect(marker?.meta['cdkd-gc-state']).toBe('done');
  });

  it('refuses while another run holds a fresh running marker, writing and deleting nothing', async () => {
    marker = {
      meta: { 'cdkd-gc-state': 'running', 'cdkd-gc-run-id': 'other', 'cdkd-gc-heartbeat': String(clock - 1000) },
      etag: '"other"',
    };
    await expect(run()).rejects.toMatchObject({ code: 'GC_CONCURRENT_RUN' });
    expect(calls).toEqual(['head']);
    expect(marker.etag).toBe('"other"');
  });

  it('takes over a dead run (heartbeat past the TTL) IfMatch on its ETag', async () => {
    marker = {
      meta: { 'cdkd-gc-state': 'running', 'cdkd-gc-heartbeat': String(clock - GC_MARKER_TTL_MS) },
      etag: '"dead"',
    };
    await run();
    const puts = send.mock.calls.map((c) => c[0]).filter((c) => c instanceof PutObjectCommand);
    expect(puts[0]!.input.IfMatch).toBe('"dead"');
    expect(calls).toContain('delete');
  });

  it('refuses when another run wins the race to write running', async () => {
    sneakBeforePut = true;
    await expect(run()).rejects.toMatchObject({ code: 'GC_CONCURRENT_RUN' });
    expect(calls).toEqual(['head', 'put:running']);
    expect(marker?.etag).toBe('"sneak"');
  });

  it.each([
    ['a state file rewritten since the scan (a deploy finished during the prompt)', [{ key: STATE, etag: '"s2"' }], 'GC_STATE_CHANGED'],
    ['a lock taken since the scan', [{ key: STATE, etag: '"s1"' }, { key: LOCK, etag: '"l"' }], 'GC_LOCKED'],
  ])('refuses on %s, deletes nothing, and still writes done', async (_label, after, code) => {
    listing = after;
    await expect(run()).rejects.toMatchObject({ code });
    expect(calls).toEqual(['head', 'put:running', 'list', 'put:done']);
  });

  it('skips the re-list when no scan ran (--force)', async () => {
    listing = [];
    await run(undefined, false);
    expect(calls).toEqual(['head', 'put:running', 'delete', 'put:done']);
  });

  it('writes done when the deletion fails, and the deletion error wins', async () => {
    await expect(run(async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(calls.at(-1)).toBe('put:done');
  });

  it('reports a lost done write without hiding the outcome', async () => {
    await run(async () => {
      marker = { meta: { 'cdkd-gc-state': 'running' }, etag: '"usurper"' };
    });
    expect(vi.mocked((logger as { warn: () => void }).warn)).toHaveBeenCalledWith(
      expect.stringContaining('another run rewrote it first')
    );
  });

  it('reports a failed done write as a warning', async () => {
    await run(async () => {
      failPut = Object.assign(new Error('SlowDown'), { name: 'SlowDown' });
    });
    expect(vi.mocked((logger as { warn: () => void }).warn)).toHaveBeenCalledWith(
      expect.stringContaining('Could not record the end of this run')
    );
  });

  describe('heartbeat', () => {
    it('renews the marker only once the interval passed, IfMatch on the last write', async () => {
      await withDeletionWindow(
        { backend, region: 'us-east-1', scanListing: undefined, command: 'cdkd gc', logger, now: () => clock },
        async (window) => {
          await window.heartbeat();
          expect(calls.filter((c) => c === 'put:running')).toHaveLength(1);
          clock += GC_HEARTBEAT_INTERVAL_MS;
          await window.heartbeat();
          expect(calls.filter((c) => c === 'put:running')).toHaveLength(2);
          expect(marker?.meta['cdkd-gc-heartbeat']).toBe(String(clock));
        }
      );
      const puts = send.mock.calls.map((c) => c[0]).filter((c) => c instanceof PutObjectCommand);
      expect(puts.map((p) => p.input.IfMatch)).toEqual([undefined, '"m1"', '"m2"']);
    });

    it('stops the deletion when another run took the marker over', async () => {
      const deleted: string[] = [];
      await expect(
        withDeletionWindow(
          { backend, region: 'us-east-1', scanListing: undefined, command: 'cdkd gc', logger, now: () => clock },
          async (window) => {
            marker = { meta: { 'cdkd-gc-state': 'running' }, etag: '"usurper"' };
            clock += GC_HEARTBEAT_INTERVAL_MS;
            await window.heartbeat();
            deleted.push('chunk');
          }
        )
      ).rejects.toMatchObject({ code: 'GC_CONCURRENT_RUN' });
      expect(deleted).toEqual([]);
    });
  });
});
