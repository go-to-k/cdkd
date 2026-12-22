/**
 * go-to-k/cdkd#8870: a deploy that reused cdkd-asset-storage assets it did not upload reads the gc
 * marker after its lock, waits out a running gc, and re-checks the assets when a gc window may
 * have closed after it looked them up.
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
  readGcMarkersForReuse,
  settleReusedAssets,
} from '../../../src/deployment/deploy-engine/deploy-flow/reused-assets-check.js';
import { ReusedAssetLedger, type ReusedAsset } from '../../../src/assets/reused-assets.js';
import { GC_MARKER_TTL_MS, type GcMarker } from '../../../src/state/gc-marker.js';
import type { DeployEngineOptions } from '../../../src/deployment/deploy-engine/options.js';

const START = 10_000_000;
const STORAGE = { assetBucket: 'cdkd-assets', containerRepo: 'cdkd-repo' };

function ledger(publishSkipped = false): ReusedAssetLedger {
  const l = new ReusedAssetLedger(STORAGE, START);
  l.noteFile('cdkd-assets', 'code.zip', 'us-east-1');
  l.noteImage('cdkd-repo', 'img-tag', 'us-east-1');
  l.publishSkipped = publishSkipped;
  return l;
}

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const engine = (options: Partial<DeployEngineOptions>) =>
  ({ options, logger, stateBackend: {} }) as never;

const marker = (patch: Partial<GcMarker>): GcMarker => ({
  state: 'done',
  runId: 'r',
  heartbeatMs: START,
  etag: '"e"',
  lastModifiedMs: START,
  ...patch,
});

let clock: number;
const sleep = vi.fn(async (ms: number) => {
  clock += ms;
});
const exists = vi.fn(async (_a: ReusedAsset) => true);

beforeEach(() => {
  clock = START + 60_000;
});

async function settle(l: ReusedAssetLedger, first: GcMarker | null | 'unreadable', later: (GcMarker | null)[] = []) {
  const readMarker = vi.fn(async () => later.shift() ?? null);
  await settleReusedAssets(
    engine({ reusedAssets: l }),
    { ledger: l, markers: new Map([['us-east-1', first]]) },
    { now: () => clock, sleep, exists, readMarker }
  );
  return readMarker;
}

describe('readGcMarkersForReuse', () => {
  it.each([
    ['no ledger', {}],
    ['a ledger with nothing reused', { reusedAssets: new ReusedAssetLedger(STORAGE) }],
    ['a nested child, whose assets its parent checks', { reusedAssets: ledger(), parentStackInfo: { parentStack: 'P', parentLogicalId: 'C', parentRegion: 'us-east-1' } }],
    ['a dry run', { reusedAssets: ledger(), dryRun: true }],
  ])('makes no call for %s', async (_label, options) => {
    const readMarker = vi.fn(async () => null);
    await expect(readGcMarkersForReuse(engine(options), { readMarker })).resolves.toBeUndefined();
    expect(readMarker).not.toHaveBeenCalled();
  });

  it('reads the marker once per asset region', async () => {
    const l = ledger();
    l.noteFile('cdkd-assets', 'other.zip', 'us-east-1');
    l.noteFile('cdkd-assets', 'far.zip', 'eu-west-1');
    const readMarker = vi.fn(async (_region: string) => null);
    const reads = await readGcMarkersForReuse(engine({ reusedAssets: l }), { readMarker });
    expect(readMarker.mock.calls.map((c) => c[0])).toEqual(['us-east-1', 'eu-west-1']);
    expect([...reads!.markers.keys()]).toEqual(['us-east-1', 'eu-west-1']);
  });

  it('records an unreadable marker instead of failing the deploy', async () => {
    const readMarker = vi.fn(async () => Promise.reject(new Error('AccessDenied')));
    const reads = await readGcMarkersForReuse(engine({ reusedAssets: ledger() }), { readMarker });
    expect(reads!.markers.get('us-east-1')).toBe('unreadable');
  });

  it('ignores storage it does not own: only the marker storage is noted', () => {
    const l = new ReusedAssetLedger(STORAGE, START);
    l.noteFile('cdk-hnb659fds-assets-123456789012-us-east-1', 'code.zip', 'us-east-1');
    l.noteImage('cdk-hnb659fds-container-assets', 'tag', 'us-east-1');
    expect(l.assets).toEqual([]);
  });
});

describe('settleReusedAssets', () => {
  it('does nothing when no gc marker exists', async () => {
    await settle(ledger(), null);
    expect(exists).not.toHaveBeenCalled();
  });

  it('does nothing when the last window closed well before this run looked its assets up', async () => {
    await settle(ledger(), marker({ lastModifiedMs: START - GC_WINDOW_SLACK_MS }));
    expect(exists).not.toHaveBeenCalled();
  });

  it.each([
    ['a done marker newer than the run start minus the slack', marker({ lastModifiedMs: START - GC_WINDOW_SLACK_MS + 1 })],
    ['a dead run (stale heartbeat) newer than the run start', marker({ state: 'running', heartbeatMs: START + 60_000 - GC_MARKER_TTL_MS, lastModifiedMs: START + 1 })],
    ['an unreadable marker', 'unreadable' as const],
  ])('re-checks every reused asset on %s, and passes when all exist', async (_label, first) => {
    await settle(ledger(), first);
    expect(exists.mock.calls.map((c) => c[0].kind).sort()).toEqual(['file', 'image']);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('waits out a running gc, then re-checks', async () => {
    const running = marker({ state: 'running', heartbeatMs: clock, lastModifiedMs: clock });
    const readMarker = await settle(ledger(), running, [
      marker({ state: 'running', heartbeatMs: clock + 5000 }),
      marker({ lastModifiedMs: clock + 10_000 }),
    ]);
    expect(readMarker).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(exists).toHaveBeenCalledTimes(2);
  });

  it('refuses after waiting the bound out', async () => {
    const forever = () => marker({ state: 'running', heartbeatMs: clock });
    const readMarker = vi.fn(async () => forever());
    await expect(
      settleReusedAssets(
        engine({}),
        { ledger: ledger(), markers: new Map([['us-east-1', forever()]]) },
        { now: () => clock, sleep, exists, readMarker }
      )
    ).rejects.toMatchObject({ code: 'ASSET_STORAGE_GC_RUNNING' });
    expect(exists).not.toHaveBeenCalled();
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
  const reads = (l: ReusedAssetLedger) => ({
    ledger: l,
    markers: new Map([['us-east-1', marker({ lastModifiedMs: clock })]]),
  });

  it('HEADs the object and reads a 404 as gone', async () => {
    sdk.s3.mockRejectedValue(Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } }));
    sdk.ecr.mockResolvedValue({ imageDetails: [{}] });
    const l = ledger();
    await expect(settleReusedAssets(engine({}), reads(l), { now: () => clock })).rejects.toMatchObject({
      code: 'ASSET_DELETED_BY_GC',
    });
    const head = sdk.s3.mock.calls[0]![0] as HeadObjectCommand;
    expect(head).toBeInstanceOf(HeadObjectCommand);
    expect(head.input).toEqual({ Bucket: 'cdkd-assets', Key: 'code.zip' });
  });

  it('describes the image by tag and reads ImageNotFoundException as gone', async () => {
    sdk.s3.mockResolvedValue({});
    sdk.ecr.mockRejectedValue(Object.assign(new Error('x'), { name: 'ImageNotFoundException' }));
    await expect(settleReusedAssets(engine({}), reads(ledger()), { now: () => clock })).rejects.toThrow(
      'cdkd-repo:img-tag'
    );
    const describe = sdk.ecr.mock.calls[0]![0] as DescribeImagesCommand;
    expect(describe.input).toEqual({ repositoryName: 'cdkd-repo', imageIds: [{ imageTag: 'img-tag' }] });
  });

  it('propagates a probe failure it cannot read as gone', async () => {
    sdk.s3.mockRejectedValue(Object.assign(new Error('SlowDown'), { name: 'SlowDown', $metadata: { httpStatusCode: 503 } }));
    sdk.ecr.mockResolvedValue({ imageDetails: [{}] });
    await expect(settleReusedAssets(engine({}), reads(ledger()), { now: () => clock })).rejects.toThrow('SlowDown');
  });
});
