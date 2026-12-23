/**
 * go-to-k/cdkd#8870: `listRawObjects`' per-page options. The gc deletion window bounds each page of
 * its state re-list, so a bucket whose listing takes longer than one bound in total still lists.
 */
import { describe, it, expect, vi, afterEach } from 'vite-plus/test';
import type { S3Client } from '@aws-sdk/client-s3';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { boundedCallSignal, GC_CALL_TIMEOUT_MS } from '../../../src/state/gc-marker.js';

vi.mock('../../../src/utils/logger.js', () => {
  const quiet = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...quiet, child: () => quiet }) };
});

const PAGES = 3;

function backendWith(send: (cmd: unknown, opts?: { abortSignal?: AbortSignal }) => Promise<unknown>) {
  const backend = new S3StateBackend({ send } as unknown as S3Client, { bucket: 'b', prefix: 'cdkd' });
  backend.clientResolved = true;
  return backend;
}

/** Each page answers after `perPageMs` on the fake clock, refusing once its signal aborted. */
function pagedSend(perPageMs: number) {
  let page = 0;
  return vi.fn(async (_cmd: unknown, opts?: { abortSignal?: AbortSignal }) => {
    vi.advanceTimersByTime(perPageMs);
    if (opts?.abortSignal?.aborted) {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    }
    page++;
    return {
      Contents: [{ Key: `k${page}`, LastModified: new Date(0), Size: 1, ETag: '"e"' }],
      IsTruncated: page < PAGES,
      ...(page < PAGES && { NextContinuationToken: `t${page}` }),
    };
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('listRawObjects page options (go-to-k/cdkd#8870)', () => {
  it('lists every page when each is fast, though the total exceeds one bound', async () => {
    vi.useFakeTimers();
    const send = pagedSend(GC_CALL_TIMEOUT_MS / 2 + 1000);
    const afterPage = vi.fn();
    const listed = await backendWith(send).listRawObjects('', {
      pageSignal: () => boundedCallSignal(),
      afterPage,
    });
    expect(listed.map((o) => o.key)).toEqual(['k1', 'k2', 'k3']);
    expect(afterPage).toHaveBeenCalledTimes(PAGES);
    expect(PAGES * (GC_CALL_TIMEOUT_MS / 2 + 1000)).toBeGreaterThan(GC_CALL_TIMEOUT_MS);
  });

  it('CONTROL: one bound over the whole listing would fail that bucket', async () => {
    vi.useFakeTimers();
    const send = pagedSend(GC_CALL_TIMEOUT_MS / 2 + 1000);
    const whole = boundedCallSignal();
    await expect(
      backendWith(send).listRawObjects('', { pageSignal: () => whole })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('stops at a page the afterPage check refuses', async () => {
    vi.useFakeTimers();
    const send = pagedSend(1);
    const stop = new Error('stopped');
    await expect(
      backendWith(send).listRawObjects('', {
        afterPage: () => {
          throw stop;
        },
      })
    ).rejects.toBe(stop);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sends no options when none are given', async () => {
    vi.useFakeTimers();
    const send = pagedSend(1);
    await backendWith(send).listRawObjects('');
    expect(send.mock.calls.every((c) => c.length === 1)).toBe(true);
  });
});

describe('listRawKeys on an incomplete page', () => {
  const pages: Array<[string, Record<string, unknown>, RegExp]> = [
    ['a truncated page without a token', { Contents: [{ Key: 'cdkd/A/us-east-1/state.json' }], IsTruncated: true }, /truncated listing/],
    ['a KeyCount above its entries', { Contents: [{ Key: 'cdkd/A/us-east-1/state.json' }], KeyCount: 2 }, /KeyCount/],
    ['an entry with no key', { Contents: [{ Key: 'cdkd/A/us-east-1/state.json' }, {}], KeyCount: 2 }, /no key/],
  ];

  it.each(pages)('refuses %s when the caller needs the whole listing', async (_l, page, why) => {
    const send = vi.fn(async () => ({ IsTruncated: false, ...page }));
    await expect(backendWith(send).listRawKeys('', true)).rejects.toThrow(why);
  });

  it.each(pages)('reads %s as main does for every other caller', async (_l, page) => {
    const send = vi.fn(async () => ({ IsTruncated: false, ...page }));
    expect(await backendWith(send).listRawKeys('')).toEqual(['cdkd/A/us-east-1/state.json']);
  });

  it('accepts a complete page whose KeyCount matches, or that carries none', async () => {
    for (const KeyCount of [1, undefined]) {
      const send = vi.fn(async () => ({ Contents: [{ Key: 'cdkd/A/us-east-1/state.json' }], KeyCount, IsTruncated: false }));
      expect(await backendWith(send).listRawKeys('', true)).toEqual(['cdkd/A/us-east-1/state.json']);
    }
  });
});
