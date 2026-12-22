/**
 * go-to-k/cdkd#8870: a deploy that uses cdkd-asset-storage assets reads the gc marker after its
 * lock, waits out a running gc (an unreadable read included), and checks every asset again when
 * a gc window may have closed after the run started, on S3's clock.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const sdk = vi.hoisted(() => ({ s3: vi.fn(), ecr: vi.fn() }));

vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>();
  return { ...actual, S3Client: vi.fn(() => ({ send: sdk.s3, destroy: vi.fn() })) };
});
vi.mock('@aws-sdk/client-ecr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-ecr')>();
  return { ...actual, ECRClient: vi.fn(() => ({ send: sdk.ecr, destroy: vi.fn() })) };
});

import { HeadObjectCommand } from '@aws-sdk/client-s3';
import { DescribeImagesCommand } from '@aws-sdk/client-ecr';
import {
  GC_WINDOW_SLACK_MS,
  readGcMarkersForUsedAssets,
  settleUsedAssets,
  resetGcMarkerWarningsForTest,
  type GcMarkerReads,
} from '../../../src/deployment/deploy-engine/deploy-flow/used-assets-check.js';
import { UsedAssetLedger, type UsedAsset } from '../../../src/assets/used-assets.js';
import { GC_MARKER_TTL_MS, type GcMarker } from '../../../src/state/gc-marker.js';
import { InterruptedError } from '../../../src/deployment/deploy-engine.js';
import type { DeployEngineOptions } from '../../../src/deployment/deploy-engine/options.js';

const START = 10_000_000;
const STORAGE = { assetBucket: 'cdkd-assets', containerRepo: 'cdkd-repo' };

function ledger(publishSkipped = false): UsedAssetLedger {
  const l = new UsedAssetLedger(STORAGE, START);
  l.noteFile('cdkd-assets', 'code.zip', 'us-east-1');
  l.noteImage('cdkd-repo', 'img-tag', 'us-east-1');
  l.publishSkipped = publishSkipped;
  return l;
}

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
let interrupted = false;
const engine = (options: Partial<DeployEngineOptions>) =>
  ({
    options,
    logger,
    stateBackend: {},
    get interrupted() {
      return interrupted;
    },
    interruptCause: null,
  }) as never;

/** A marker read on a host whose clock equals S3's, at local time `at`. */
const marker = (patch: Partial<GcMarker>, at = clock): GcMarker => ({
  state: 'done',
  runId: 'r',
  etag: '"e"',
  lastModifiedMs: START,
  serverNowMs: at,
  clockOffsetMs: 0,
  ...patch,
});

let clock: number;
const sleep = vi.fn(async (ms: number) => {
  clock += ms;
});
const exists = vi.fn(async (_a: UsedAsset) => true);
const denied = () => Object.assign(new Error('AccessDenied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
const slow = () => Object.assign(new Error('SlowDown'), { name: 'SlowDown', $metadata: { httpStatusCode: 503 } });

beforeEach(() => {
  clock = START + 60_000;
  interrupted = false;
  resetGcMarkerWarningsForTest();
});

type Read = GcMarker | null | { unreadable: unknown };

async function settle(
  l: UsedAssetLedger,
  first: Read,
  later: (GcMarker | null | Error)[] = [],
  region = 'us-east-1'
) {
  const readMarker = vi.fn(async () => {
    const next = later.shift() ?? null;
    if (next instanceof Error) throw next;
    return next;
  });
  await settleUsedAssets(
    engine({ usedAssets: l }),
    { ledger: l, markers: new Map([[region, first]]) } as GcMarkerReads,
    { now: () => clock, sleep, exists, readMarker }
  );
  return readMarker;
}

describe('readGcMarkersForUsedAssets', () => {
  it.each([
    ['no ledger', {}],
    ['a ledger with no cdkd-storage asset', { usedAssets: new UsedAssetLedger(STORAGE) }],
    [
      'a nested child, whose assets its parent checks',
      { usedAssets: ledger(), parentStackInfo: { parentStack: 'P', parentLogicalId: 'C', parentRegion: 'us-east-1' } },
    ],
    ['a dry run', { usedAssets: ledger(), dryRun: true }],
  ])('makes no call for %s', async (_label, options) => {
    const readMarker = vi.fn(async () => null);
    await expect(readGcMarkersForUsedAssets(engine(options), { readMarker })).resolves.toBeUndefined();
    expect(readMarker).not.toHaveBeenCalled();
  });

  it('reads the marker once per asset region', async () => {
    const l = ledger();
    l.noteFile('cdkd-assets', 'other.zip', 'us-east-1');
    l.noteFile('cdkd-assets', 'far.zip', 'eu-west-1');
    const readMarker = vi.fn(async (_region: string) => null);
    const reads = await readGcMarkersForUsedAssets(engine({ usedAssets: l }), { readMarker });
    expect(readMarker.mock.calls.map((c) => c[0])).toEqual(['us-east-1', 'eu-west-1']);
    expect([...reads!.markers.keys()]).toEqual(['us-east-1', 'eu-west-1']);
  });

  it('aborts the first marker read on Ctrl-C, so the post-lock reads do not stall', async () => {
    let seen: AbortSignal | undefined;
    const readMarker = vi.fn(
      (_region: string, signal?: AbortSignal) =>
        new Promise<GcMarker | null>((_, reject) => {
          seen = signal;
          signal?.addEventListener('abort', () => reject(signal.reason));
          interrupted = true;
        })
    );
    const started = Date.now();
    const reads = await readGcMarkersForUsedAssets(engine({ usedAssets: ledger() }), { readMarker });
    expect(seen?.aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(reads!.markers.get('us-east-1')).toHaveProperty('unreadable');
    await expect(
      settleUsedAssets(engine({}), reads!, { now: () => clock, sleep, exists, readMarker })
    ).rejects.toBeInstanceOf(InterruptedError);
  });

  it('records an unreadable marker with its error instead of failing at once', async () => {
    const error = denied();
    const reads = await readGcMarkersForUsedAssets(engine({ usedAssets: ledger() }), {
      readMarker: async () => Promise.reject(error),
    });
    expect(reads!.markers.get('us-east-1')).toEqual({ unreadable: error });
  });

  it('keeps only the storage the marker names', () => {
    const l = new UsedAssetLedger(STORAGE, START);
    l.noteFile('cdk-hnb659fds-assets-123456789012-us-east-1', 'code.zip', 'us-east-1');
    l.noteImage('cdk-hnb659fds-container-assets', 'tag', 'us-east-1');
    expect(l.assets).toEqual([]);
  });
});

describe('settleUsedAssets', () => {
  it('checks nothing when no gc marker exists', async () => {
    await settle(ledger(), null);
    expect(exists).not.toHaveBeenCalled();
  });

  it('checks nothing when the last window closed well before this run started', async () => {
    await settle(ledger(), marker({ lastModifiedMs: START - GC_WINDOW_SLACK_MS }));
    expect(exists).not.toHaveBeenCalled();
  });

  it.each([
    ['a done marker newer than the run start minus the slack', marker({ lastModifiedMs: START - GC_WINDOW_SLACK_MS + 1 })],
    ['a dead run: running, last renewed past the TTL on S3 clock, after the run start', marker({ state: 'running', lastModifiedMs: START + 1, serverNowMs: START + 1 + GC_MARKER_TTL_MS })],
  ])('checks every asset again on %s, and passes when all exist', async (_label, first) => {
    await settle(ledger(), first);
    expect(exists.mock.calls.map((c) => c[0].kind).sort()).toEqual(['file', 'image']);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("converts the run start to S3's clock with the offset its read measured", async () => {
    // S3 runs an hour ahead: a window that closed an hour after the local start, in S3 time, is
    // the same instant as the start and must be checked.
    const hour = 3_600_000;
    await settle(
      ledger(),
      marker({ lastModifiedMs: START + hour - GC_WINDOW_SLACK_MS + 1, serverNowMs: clock + hour, clockOffsetMs: hour })
    );
    expect(exists).toHaveBeenCalledTimes(2);
    exists.mockClear();
    await settle(
      ledger(),
      marker({ lastModifiedMs: START + hour - GC_WINDOW_SLACK_MS, serverNowMs: clock + hour, clockOffsetMs: hour })
    );
    expect(exists).not.toHaveBeenCalled();
  });

  it('waits out a running gc, then checks again', async () => {
    const running = () => marker({ state: 'running', lastModifiedMs: clock, serverNowMs: clock });
    const readMarker = await settle(ledger(), running(), [running(), marker({ lastModifiedMs: clock + 10_000 })]);
    expect(readMarker).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalled();
    expect(exists).toHaveBeenCalledTimes(2);
  });

  it('keeps waiting through an unreadable read while a window is running', async () => {
    const running = marker({ state: 'running', lastModifiedMs: clock, serverNowMs: clock });
    const readMarker = await settle(ledger(), running, [slow(), slow(), slow(), slow(), marker({ lastModifiedMs: clock })]);
    expect(readMarker).toHaveBeenCalledTimes(5);
    expect(exists).toHaveBeenCalledTimes(2);
  });

  it('refuses when a running window cannot be read back until the bound', async () => {
    const running = marker({ state: 'running', lastModifiedMs: clock, serverNowMs: clock });
    const forever = Array.from({ length: 1000 }, () => slow());
    await expect(settle(ledger(), running, forever)).rejects.toMatchObject({
      code: 'ASSET_STORAGE_GC_MARKER_UNREADABLE',
    });
    expect(exists).not.toHaveBeenCalled();
  });

  it('retries a first read that fails, then proceeds on an answer', async () => {
    const readMarker = await settle(ledger(), { unreadable: slow() }, [slow(), null]);
    expect(readMarker).toHaveBeenCalledTimes(2);
    expect(exists).not.toHaveBeenCalled();
  });

  it('refuses after the retries when no read succeeds, never approving', async () => {
    await expect(settle(ledger(), { unreadable: slow() }, [slow(), slow(), slow()])).rejects.toMatchObject({
      code: 'ASSET_STORAGE_GC_MARKER_UNREADABLE',
    });
    expect(exists).not.toHaveBeenCalled();
  });

  it.each([
    ['on the first read', { unreadable: denied() } as Read, [] as (GcMarker | null | Error)[]],
    [
      'while waiting on a running window',
      marker({ state: 'running', lastModifiedMs: START + 60_000, serverNowMs: START + 60_000 }),
      [denied()],
    ],
  ])('on AccessDenied %s, warns once naming the grant and proceeds unchecked', async (_l, first, later) => {
    logger.warn.mockClear();
    const l = ledger();
    l.noteFile('cdkd-assets', 'other.zip', 'us-east-1');
    exists.mockImplementation(async () => false);
    await expect(settle(l, first, later)).resolves.toBeDefined();
    expect(exists).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]![0]).toContain('s3:GetObject');
    expect(logger.warn.mock.calls[0]![0]).toContain('_cdkd-gc/*');
    expect(logger.warn.mock.calls[0]![0]).toContain('not protected');
  });

  it('warns once per region on AccessDenied, and still checks a region it can read', async () => {
    logger.warn.mockClear();
    const l = ledger();
    l.noteFile('cdkd-assets', 'far.zip', 'eu-west-1');
    await settleUsedAssets(
      engine({}),
      {
        ledger: l,
        markers: new Map<string, Read>([
          ['us-east-1', { unreadable: denied() }],
          ['eu-west-1', marker({ lastModifiedMs: clock })],
        ]),
      } as GcMarkerReads,
      { now: () => clock, sleep, exists, readMarker: vi.fn() }
    );
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(exists.mock.calls.map((c) => c[0].region)).toEqual(['eu-west-1']);
  });

  it('warns once per deploy run, not once per stack, naming s3:ListBucket too', async () => {
    logger.warn.mockClear();
    await settle(ledger(), { unreadable: denied() });
    await settle(ledger(), { unreadable: denied() });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]![0]).toContain('s3:ListBucket');
  });

  it('refuses, and does not warn, on a failure other than AccessDenied', async () => {
    logger.warn.mockClear();
    await expect(settle(ledger(), { unreadable: slow() }, [slow(), slow()])).rejects.toMatchObject({
      code: 'ASSET_STORAGE_GC_MARKER_UNREADABLE',
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('refuses after waiting the bound out', async () => {
    const forever = () => marker({ state: 'running', lastModifiedMs: clock, serverNowMs: clock });
    const readMarker = vi.fn(async () => forever());
    await expect(
      settleUsedAssets(
        engine({}),
        { ledger: ledger(), markers: new Map([['us-east-1', forever()]]) } as GcMarkerReads,
        { now: () => clock, sleep, exists, readMarker }
      )
    ).rejects.toMatchObject({ code: 'ASSET_STORAGE_GC_RUNNING' });
    expect(exists).not.toHaveBeenCalled();
  });

  it('stops waiting on Ctrl-C within a poll slice, so the lock is released', async () => {
    const running = () => marker({ state: 'running', lastModifiedMs: clock, serverNowMs: clock });
    sleep.mockImplementation(async (ms: number) => {
      clock += ms;
      interrupted = true;
    });
    const readMarker = vi.fn(async () => running());
    await expect(
      settleUsedAssets(
        engine({}),
        { ledger: ledger(), markers: new Map([['us-east-1', running()]]) } as GcMarkerReads,
        { now: () => clock, sleep, exists, readMarker }
      )
    ).rejects.toBeInstanceOf(InterruptedError);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(readMarker).not.toHaveBeenCalled();
  });

  it('ends the wait on Ctrl-C even while a marker read is in flight', async () => {
    const running = marker({ state: 'running', lastModifiedMs: clock, serverNowMs: clock });
    let seen: AbortSignal | undefined;
    const readMarker = vi.fn(
      (_region: string, signal?: AbortSignal) =>
        new Promise<GcMarker | null>((_, reject) => {
          seen = signal;
          signal?.addEventListener('abort', () => reject(signal.reason));
          interrupted = true;
        })
    );
    const started = Date.now();
    await expect(
      settleUsedAssets(
        engine({}),
        { ledger: ledger(), markers: new Map([['us-east-1', running]]) } as GcMarkerReads,
        { now: () => clock, sleep, exists, readMarker }
      )
    ).rejects.toBeInstanceOf(InterruptedError);
    expect(seen).toBeDefined();
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('settles each region on its own marker', async () => {
    const l = ledger();
    l.noteFile('cdkd-assets', 'far.zip', 'eu-west-1');
    await settleUsedAssets(
      engine({}),
      {
        ledger: l,
        markers: new Map<string, Read>([
          ['us-east-1', null],
          ['eu-west-1', marker({ lastModifiedMs: clock })],
        ]),
      } as GcMarkerReads,
      { now: () => clock, sleep, exists, readMarker: vi.fn() }
    );
    expect(exists.mock.calls.map((c) => c[0])).toEqual([
      { kind: 'file', bucket: 'cdkd-assets', key: 'far.zip', region: 'eu-west-1' },
    ]);
  });

  it('refuses before provisioning, naming the gone asset and the re-run remedy', async () => {
    exists.mockImplementation(async (a) => a.kind !== 'file');
    const error = await settle(ledger(), marker({ lastModifiedMs: clock })).catch((e: Error) => e);
    expect(error).toMatchObject({ code: 'ASSET_DELETED_BY_GC' });
    expect((error as Error).message).toContain('s3://cdkd-assets/code.zip');
    expect((error as Error).message).not.toContain('img-tag');
    expect((error as Error).message).toContain('Re-run the deploy: it uploads them again.');
  });

  it('names --skip-assets in the remedy when the run skipped publishing', async () => {
    exists.mockImplementation(async () => false);
    await expect(settle(ledger(true), marker({ lastModifiedMs: clock }))).rejects.toThrow(
      'Re-run the deploy without --skip-assets'
    );
  });
});

describe('the default existence probes', () => {
  const reads = (l: UsedAssetLedger): GcMarkerReads => ({
    ledger: l,
    markers: new Map([['us-east-1', marker({ lastModifiedMs: clock })]]),
  });

  it('HEADs the object and reads a 404 as gone', async () => {
    sdk.s3.mockRejectedValue(Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } }));
    sdk.ecr.mockResolvedValue({ imageDetails: [{}] });
    await expect(settleUsedAssets(engine({}), reads(ledger()), { now: () => clock })).rejects.toMatchObject({
      code: 'ASSET_DELETED_BY_GC',
    });
    const head = sdk.s3.mock.calls[0]![0] as HeadObjectCommand;
    expect(head).toBeInstanceOf(HeadObjectCommand);
    expect(head.input).toEqual({ Bucket: 'cdkd-assets', Key: 'code.zip' });
  });

  it.each([
    ['ImageNotFoundException', () => Promise.reject(Object.assign(new Error('x'), { name: 'ImageNotFoundException' }))],
    ['RepositoryNotFoundException', () => Promise.reject(Object.assign(new Error('x'), { name: 'RepositoryNotFoundException' }))],
    ['an empty imageDetails', () => Promise.resolve({ imageDetails: [] })],
  ])('looks the image up by tag and reads %s as gone', async (_label, answer) => {
    sdk.s3.mockResolvedValue({});
    sdk.ecr.mockImplementation(answer);
    await expect(settleUsedAssets(engine({}), reads(ledger()), { now: () => clock })).rejects.toThrow(
      'cdkd-repo:img-tag'
    );
    const describe = sdk.ecr.mock.calls[0]![0] as DescribeImagesCommand;
    expect(describe.input).toEqual({ repositoryName: 'cdkd-repo', imageIds: [{ imageTag: 'img-tag' }] });
  });

  it('checks again with one S3 and one ECR client per region', async () => {
    const { S3Client } = await import('@aws-sdk/client-s3');
    const { ECRClient } = await import('@aws-sdk/client-ecr');
    vi.mocked(S3Client).mockClear();
    vi.mocked(ECRClient).mockClear();
    sdk.s3.mockResolvedValue({});
    sdk.ecr.mockResolvedValue({ imageDetails: [{}] });
    const l = ledger();
    l.noteFile('cdkd-assets', 'second.zip', 'us-east-1');
    l.noteImage('cdkd-repo', 'second-tag', 'us-east-1');
    await settleUsedAssets(engine({}), reads(l), { now: () => clock });
    expect(sdk.s3).toHaveBeenCalledTimes(2);
    expect(sdk.ecr).toHaveBeenCalledTimes(2);
    expect(vi.mocked(S3Client)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ECRClient)).toHaveBeenCalledTimes(1);
  });

  it('propagates a probe failure it cannot read as gone', async () => {
    sdk.s3.mockRejectedValue(slow());
    sdk.ecr.mockResolvedValue({ imageDetails: [{}] });
    await expect(settleUsedAssets(engine({}), reads(ledger()), { now: () => clock })).rejects.toThrow('SlowDown');
  });
});
