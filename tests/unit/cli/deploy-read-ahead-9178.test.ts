import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type * as VerifyModule from '../../../src/assets/asset-storage/verify.js';

const verify = vi.hoisted(() => vi.fn(async (..._args: unknown[]): Promise<void> => undefined));
vi.mock('../../../src/assets/asset-storage/verify.js', async (importOriginal) => ({
  ...(await importOriginal<typeof VerifyModule>()),
  verifyAssetStorageExists: verify,
}));

import {
  AssetModeResolver,
  type AssetStorageRead,
} from '../../../src/assets/asset-storage.js';
import { startReadAhead } from '../../../src/cli/commands/deploy/read-ahead.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const dir = mkdtempSync(join(tmpdir(), 'cdkd-read-ahead-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const manifest = (name: string, body: string): string => {
  const path = join(dir, `${name}.assets.json`);
  writeFileSync(path, body);
  return path;
};
const WITH_ASSET = manifest(
  'with',
  JSON.stringify({
    version: '36.0.0',
    files: {
      a: {
        source: { path: 'asset.a', packaging: 'zip' },
        destinations: { d: { bucketName: 'b', objectKey: 'a.zip' } },
      },
    },
  })
);
const WITHOUT_ASSET = manifest('without', JSON.stringify({ version: '36.0.0', files: {} }));
const MALFORMED = manifest('malformed', '{');

const stack = (region: string | undefined, assetManifestPath?: string): StackInfo =>
  ({ stackName: `S${region}`, region, assetManifestPath }) as unknown as StackInfo;

const run = (
  stacks: StackInfo[],
  over: { rawNamedRegion?: string; readAssetStorage?: boolean } = {}
) => {
  const getRawObject = vi.fn(async (_key: string): Promise<string | null> => null);
  const regionFor = vi.fn(async (_name: string, pinned?: string) => pinned ?? 'eu-west-1');
  const storageReads = new Map<string, AssetStorageRead>();
  startReadAhead({
    stacks,
    regionFor,
    stateBackend: { getRawObject },
    accountId: async () => '111122223333',
    profile: 'dev',
    rawNamedRegion: undefined,
    readAssetStorage: true,
    storageReads,
    ...over,
  });
  return { getRawObject, regionFor, storageReads };
};

beforeEach(() => vi.clearAllMocks());

describe('startReadAhead', () => {
  it('reads one marker per region that publishes assets, and resolves every region', async () => {
    const { getRawObject, regionFor, storageReads } = run([
      stack('us-east-1', WITH_ASSET),
      stack('us-east-1', WITH_ASSET),
      stack('us-west-2', WITHOUT_ASSET),
      stack('ap-south-1'),
      stack('ap-south-2', MALFORMED),
      stack(undefined, WITH_ASSET),
    ]);
    await new Promise((resolve) => setImmediate(resolve));
    expect([...storageReads.keys()]).toEqual(['us-east-1', 'eu-west-1']);
    expect(getRawObject).toHaveBeenCalledTimes(2);
    expect(regionFor).toHaveBeenCalledTimes(6);
  });

  it('spells a region the command line names as the work graph asks for it', () => {
    const { storageReads } = run([stack(undefined, WITH_ASSET)], { rawNamedRegion: 'US-EAST-1' });
    expect([...storageReads.keys()]).toEqual(['US-EAST-1']);
  });

  it('reads no marker when the run uses none', () => {
    expect(run([stack('us-east-1', WITH_ASSET)], { readAssetStorage: false }).storageReads.size).toBe(0);
  });

  const MARKER = JSON.stringify({
    version: 1,
    assetSupportVersion: 1,
    region: 'us-east-1',
    accountId: '111122223333',
    assetBucket: 'cdkd-assets-111122223333-us-east-1',
    containerRepo: 'cdkd-container-assets-111122223333-us-east-1',
  });
  const start = (getRawObject: () => Promise<string | null>): Map<string, AssetStorageRead> => {
    const storageReads = new Map<string, AssetStorageRead>();
    startReadAhead({
      stacks: [stack('us-east-1', WITH_ASSET)],
      regionFor: async () => 'us-east-1',
      stateBackend: { getRawObject },
      accountId: async () => '111122223333',
      profile: 'dev',
      rawNamedRegion: undefined,
      readAssetStorage: true,
      storageReads,
    });
    return storageReads;
  };
  const resolveMode = (
    getRawObject: () => Promise<string | null>,
    storageReads: Map<string, AssetStorageRead>,
    onMarker = vi.fn()
  ) =>
    new AssetModeResolver({ getRawObject } as unknown as S3StateBackend, '111122223333', {
      storageReads,
      profile: 'dev',
      suppressLegacyNotice: true,
    }).resolve('us-east-1', onMarker);

  it.each([
    ['a marker', MARKER, 'cdkd-assets', 1],
    ['no marker', null, 'legacy', 0],
  ])('with %s, makes the only reads the asset mode needs', async (_name, body, mode, checks) => {
    const getRawObject = vi.fn(async () => body);
    const storageReads = start(getRawObject);
    const onMarker = vi.fn();
    expect((await resolveMode(getRawObject, storageReads, onMarker)).mode).toBe(mode);
    expect(getRawObject).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledTimes(checks);
    expect(onMarker).toHaveBeenCalledTimes(checks);
    if (checks > 0) {
      expect(verify.mock.calls[0]!.slice(1)).toEqual([
        '111122223333',
        'us-east-1',
        { profile: 'dev' },
      ]);
    }
  });

  it.each([
    ['a failed marker read', async () => Promise.reject(new Error('SlowDown')), undefined],
    ['a malformed marker', async () => '{', undefined],
    ['missing storage', async () => MARKER, new Error('no bucket')],
  ])('forgets %s, so the asset mode reads again and reports it', async (_name, read, missing) => {
    if (missing) verify.mockRejectedValueOnce(missing);
    const storageReads = start(read);
    await new Promise((resolve) => setImmediate(resolve));
    expect(storageReads.size).toBe(0);
    const getRawObject = vi.fn(async () => MARKER);
    expect((await resolveMode(getRawObject, storageReads)).mode).toBe('cdkd-assets');
    expect(getRawObject).toHaveBeenCalledTimes(1);
  });

  it('fails a resolver that already waits for the read, as its own read would', async () => {
    let fail = (_error: Error): void => undefined;
    verify.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    const read = async (): Promise<string> => MARKER;
    const mode = resolveMode(read, start(read));
    const outcome = expect(mode).rejects.toThrow('no bucket');
    await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(1), { timeout: 4_000 });
    fail(new Error('no bucket'));
    await outcome;
  });

  it.each([
    ['the account id', { accountId: async () => Promise.reject(new Error('ExpiredToken')) }],
    ['the region', { regionFor: async () => Promise.reject(new Error('two regions')) }],
  ])('leaves a failure to resolve %s to the read that needs it', async (_name, over) => {
    const storageReads = new Map<string, AssetStorageRead>();
    startReadAhead({
      stacks: [stack(undefined, WITH_ASSET), stack('us-east-1', WITH_ASSET)],
      regionFor: async () => 'us-east-1',
      stateBackend: { getRawObject: async () => MARKER },
      accountId: async () => '111122223333',
      profile: undefined,
      rawNamedRegion: undefined,
      readAssetStorage: true,
      storageReads,
      ...over,
    });
    // An unhandled rejection here would fail the run.
    await new Promise((resolve) => setImmediate(resolve));
    expect(storageReads.size).toBe('accountId' in over ? 0 : 1);
  });
});
