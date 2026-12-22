/**
 * go-to-k/cdkd#8870: `withDeletionWindow`, the bracket `cdkd gc` and `cdkd bootstrap --destroy`
 * put around their asset deletion. The fake marker honours S3's conditional writes.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import {
  GC_LEASE_MARGIN_MS,
  boundedClient,
  withDeletionWindow,
} from '../../../src/cli/commands/gc/deletion-window.js';
import {
  GC_CALL_TIMEOUT_MS,
  GC_HEARTBEAT_INTERVAL_MS,
  GC_MARKER_TTL_MS,
} from '../../../src/state/gc-marker.js';
import type { ListedStateObject } from '../../../src/cli/commands/state-file-keys.js';

const STATE = 'cdkd/App/us-east-1/state.json';
const LOCK = 'cdkd/App/us-east-1/lock.json';

let marker: { meta: Record<string, string>; etag: string; at?: Date } | null;
let etags: number;
let listing: ListedStateObject[];
let clock: number;
let failPut: Error | undefined;
let sneakBeforePut: boolean;
let failPurge: Error | undefined;
let listRawObjectsHook: (() => void) | undefined;
/** How long the next PUT's response takes, on the window's clock. */
let slowPut: number;
const calls: string[] = [];
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

const send = vi.fn(async (cmd: unknown) => {
  if (cmd instanceof HeadObjectCommand) {
    calls.push('head');
    if (marker === null) {
      throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
    }
    return { ETag: marker.etag, LastModified: marker.at ?? new Date(), Metadata: marker.meta };
  }
  if (cmd instanceof PutObjectCommand) {
    const { IfMatch, IfNoneMatch, Metadata } = cmd.input;
    calls.push(`put:${Metadata?.['cdkd-gc-state']}`);
    if (failPut) throw failPut;
    clock += slowPut;
    slowPut = 0;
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
    listRawObjectsHook?.();
    return listing;
  }),
  purgeNoncurrentVersions: vi.fn(async (keys: string[]) => {
    calls.push(`purge:${keys.join(',')}`);
    if (failPurge) throw failPurge;
  }),
} as never;

const run = (fn: () => Promise<void> = async () => void calls.push('delete'), scan = true) =>
  withDeletionWindow(
    {
      backend,
      region: 'us-east-1',
      scanListing: scan ? [{ key: STATE, etag: '"s1"' }] : undefined,
      rerun: 'cdkd gc',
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
  failPurge = undefined;
  listRawObjectsHook = undefined;
  slowPut = 0;
  listing = [{ key: STATE, etag: '"s1"' }];
  calls.length = 0;
});

describe('withDeletionWindow', () => {
  it('writes running, re-lists, deletes, then writes done over its own running', async () => {
    await run();
    expect(calls).toEqual(['head', 'put:running', 'list', 'delete', 'put:done', 'purge:_cdkd-gc/us-east-1.json']);
    const puts = send.mock.calls.map((c) => c[0]).filter((c) => c instanceof PutObjectCommand);
    expect(puts[0]!.input.IfNoneMatch).toBe('*');
    expect(puts[1]!.input.IfMatch).toBe('"m1"');
    expect(marker?.meta['cdkd-gc-state']).toBe('done');
  });

  it('refuses while another run holds a fresh running marker, writing and deleting nothing', async () => {
    marker = {
      meta: { 'cdkd-gc-state': 'running', 'cdkd-gc-run-id': 'other' },
      at: new Date(Date.now() - 1000),
      etag: '"other"',
    };
    await expect(run()).rejects.toMatchObject({ code: 'GC_CONCURRENT_RUN' });
    expect(calls).toEqual(['head']);
    expect(marker.etag).toBe('"other"');
  });

  it('takes over a dead run (heartbeat past the TTL) IfMatch on its ETag', async () => {
    marker = {
      meta: { 'cdkd-gc-state': 'running', 'cdkd-gc-heartbeat': String(Date.now() + 10 ** 9) },
      at: new Date(Date.now() - GC_MARKER_TTL_MS - 1000),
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
    expect(calls).toEqual(['head', 'put:running', 'list', 'put:done', 'purge:_cdkd-gc/us-east-1.json']);
  });

  it('skips the re-list when no scan ran (--force)', async () => {
    listing = [];
    await run(undefined, false);
    expect(calls).toEqual(['head', 'put:running', 'delete', 'put:done', 'purge:_cdkd-gc/us-east-1.json']);
  });

  it.each([
    ['a TimeoutError', Object.assign(new Error('t'), { name: 'TimeoutError' })],
    ['an AbortError', Object.assign(new Error('a'), { name: 'AbortError' })],
  ])('leaves running to age out after %s, which S3 may still complete', async (_label, error) => {
    await expect(run(async () => Promise.reject(error))).rejects.toBe(error);
    expect(calls).toEqual(['head', 'put:running', 'list']);
    expect(marker?.meta['cdkd-gc-state']).toBe('running');
    expect(vi.mocked((logger as { warn: () => void }).warn)).toHaveBeenCalledWith(
      expect.stringMatching(/stays running and ends 5 minutes after its last renewal: deploys .* wait up to that long/)
    );
  });

  it('leaves running after a plain ECONNRESET from a send whose bound fired mid-body', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const inner = {
        send: vi.fn((_cmd: unknown, opts?: { abortSignal?: AbortSignal }) => {
          vi.advanceTimersByTime(GC_CALL_TIMEOUT_MS);
          expect(opts?.abortSignal?.aborted).toBe(true);
          return Promise.reject(Object.assign(new Error('aborted'), { code: 'ECONNRESET' }));
        }),
      };
      const reset = await run(async () => {
        await boundedClient(inner).send('DeleteObjects' as never);
      }).catch((e: Error) => e);
      expect(reset).toMatchObject({ code: 'ECONNRESET' });
      expect(calls).toEqual(['head', 'put:running', 'list']);
      expect(marker?.meta['cdkd-gc-state']).toBe('running');
    } finally {
      vi.useRealTimers();
    }
  });

  it('CONTROL: the same ECONNRESET before any bound fired closes the window', async () => {
    const inner = {
      send: vi.fn((_command: unknown) =>
        Promise.reject(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))
      ),
    };
    await expect(
      run(async () => {
        await boundedClient(inner).send('DeleteObjects' as never);
      })
    ).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(calls.slice(-2)).toEqual(['put:done', 'purge:_cdkd-gc/us-east-1.json']);
  });

  it('writes done when the deletion fails, and the deletion error wins', async () => {
    await expect(run(async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(calls.slice(-2)).toEqual(['put:done', 'purge:_cdkd-gc/us-east-1.json']);
  });

  it('reports a lost done write without hiding the outcome, and purges nothing then', async () => {
    await run(async () => {
      marker = { meta: { 'cdkd-gc-state': 'running' }, etag: '"usurper"' };
    });
    expect(vi.mocked((logger as { warn: () => void }).warn)).toHaveBeenCalledWith(
      expect.stringContaining('another run rewrote it first')
    );
    expect(calls.filter((c) => c.startsWith('purge:'))).toEqual([]);
  });

  it("purges the marker's noncurrent versions after done, and only warns when that fails", async () => {
    failPurge = Object.assign(new Error('SlowDown'), { name: 'SlowDown' });
    await run();
    expect(calls.slice(-2)).toEqual(['put:done', 'purge:_cdkd-gc/us-east-1.json']);
    expect(vi.mocked((logger as { warn: () => void }).warn)).toHaveBeenCalledWith(
      expect.stringContaining('Could not purge the earlier versions')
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
        { backend, region: 'us-east-1', scanListing: undefined, rerun: 'cdkd gc', logger, now: () => clock },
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

    it('beats right after the re-list, before the caller deletes anything', async () => {
      listRawObjectsHook = () => {
        clock += GC_HEARTBEAT_INTERVAL_MS;
      };
      await run();
      expect(calls).toEqual([
        'head',
        'put:running',
        'list',
        'put:running',
        'delete',
        'put:done',
        'purge:_cdkd-gc/us-east-1.json',
      ]);
    });

    it('stops before a chunk once its last renewal could read as dead, deleting nothing more', async () => {
      const deleted: string[] = [];
      await expect(
        withDeletionWindow(
          { backend, region: 'us-east-1', scanListing: undefined, rerun: 'cdkd gc', logger, now: () => clock },
          async (window) => {
            await window.heartbeat();
            deleted.push('chunk-1');
            clock += GC_MARKER_TTL_MS - GC_HEARTBEAT_INTERVAL_MS;
            await window.heartbeat();
            deleted.push('chunk-2');
          }
        )
      ).rejects.toMatchObject({ code: 'GC_CONCURRENT_RUN' });
      expect(deleted).toEqual(['chunk-1']);
      expect(calls.filter((c) => c === 'put:running')).toHaveLength(1);
    });

    it('stops after a renewal whose response came back too late, deleting nothing more', async () => {
      const deleted: string[] = [];
      await expect(
        withDeletionWindow(
          { backend, region: 'us-east-1', scanListing: undefined, rerun: 'cdkd gc', logger, now: () => clock },
          async (window) => {
            clock += GC_HEARTBEAT_INTERVAL_MS;
            slowPut = GC_LEASE_MARGIN_MS;
            await window.heartbeat();
            deleted.push('chunk');
          }
        )
      ).rejects.toMatchObject({ code: 'GC_CONCURRENT_RUN' });
      expect(deleted).toEqual([]);
      // The renewal landed, so the run's own done still closes the window.
      expect(calls.slice(-2)).toEqual(['put:done', 'purge:_cdkd-gc/us-east-1.json']);
    });

    it('stops after a slow first write, before the re-list', async () => {
      slowPut = GC_LEASE_MARGIN_MS;
      await expect(run()).rejects.toMatchObject({ code: 'GC_CONCURRENT_RUN' });
      expect(calls).not.toContain('list');
      expect(calls).not.toContain('delete');
    });

    it('stops the deletion when another run took the marker over', async () => {
      const deleted: string[] = [];
      await expect(
        withDeletionWindow(
          { backend, region: 'us-east-1', scanListing: undefined, rerun: 'cdkd gc', logger, now: () => clock },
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

describe('every call in the window is bounded', () => {
  it('the lease margin leaves room for one bounded call after the last renewal', () => {
    expect(GC_LEASE_MARGIN_MS).toBe(GC_MARKER_TTL_MS - GC_HEARTBEAT_INTERVAL_MS - GC_CALL_TIMEOUT_MS);
    expect(GC_LEASE_MARGIN_MS).toBeGreaterThan(GC_HEARTBEAT_INTERVAL_MS);
  });

  it('boundedClient sends with an abort signal that fires after the call timeout', async () => {
    vi.useFakeTimers();
    try {
      const inner = { send: vi.fn(async (_cmd: unknown, _opts?: { abortSignal?: AbortSignal }) => 'ok') };
      await boundedClient(inner).send('cmd' as never);
      const signal = inner.send.mock.calls[0]![1]!.abortSignal!;
      expect(signal.aborted).toBe(false);
      vi.advanceTimersByTime(GC_CALL_TIMEOUT_MS);
      expect(signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the state re-list bounds each page and checks the lease after it', async () => {
    await run();
    const opts = (backend as unknown as { listRawObjects: ReturnType<typeof vi.fn> }).listRawObjects
      .mock.calls[0]![1] as { pageSignal: () => AbortSignal; afterPage: () => void };
    expect(opts.pageSignal()).toBeInstanceOf(AbortSignal);
    expect(opts.pageSignal()).not.toBe(opts.pageSignal());
    clock += GC_LEASE_MARGIN_MS;
    expect(() => opts.afterPage()).toThrow(/Stopped deleting/);
  });

  it('the marker read and write pass a bounded signal', async () => {
    await run();
    for (const [cmd, opts] of send.mock.calls as unknown as [unknown, { abortSignal?: AbortSignal }][]) {
      if (cmd instanceof HeadObjectCommand || cmd instanceof PutObjectCommand) {
        expect(opts?.abortSignal).toBeInstanceOf(AbortSignal);
      }
    }
  });
});
