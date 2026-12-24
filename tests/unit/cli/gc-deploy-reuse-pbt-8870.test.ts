/**
 * go-to-k/cdkd#8870, the property twin of `specs/tla/gc-scan`'s `ReusedAssetKept`
 * (CdkdGcScan.tla, `ReuseSpec`): two real `cdkd gc` runs and a deploy that reuses an old,
 * unreferenced asset B, every backend call interleaved by fast-check's scheduler. Whenever the
 * deploy reads B, and whenever its state names B, B exists.
 *
 * The deploy is the model's: the real early lookup (`FileAssetLookup`, after the ledger exists), its
 * answer used later by the publish (a miss uploads B again), the lock, the real gc-marker read and used-asset check, the read, the
 * save naming B. gc is `gcCommand` itself against in-memory buckets.
 *
 * CDKD_PBT_SEED explores another seed and CDKD_PBT_RUNS sets the run count.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';

const w = vi.hoisted(() => ({
  step: async (): Promise<void> => undefined,
  state: new Map<string, string>(),
  marker: null as null | { meta: Record<string, string>; etag: string; at: Date },
  markerWrites: 0,
  asset: null as null | { lastModified: Date },
  /** Holds every marker write until two runs have read the marker (or one finished). */
  race: null as null | { heads: number; release: () => void; held: Promise<void> },
}));

function armRace(): void {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  w.race = { heads: 0, release, held };
}

const B = 'b'.repeat(64) + '.zip';
const BUCKET = 'cdkd-assets-123456789012-us-east-1';
const STATE = 'cdkd/App/us-east-1/state.json';
const LOCK = 'cdkd/App/us-east-1/lock.json';
const notFound = () =>
  Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });

async function markerSend(
  cmd: { constructor: { name: string }; input: Record<string, unknown> },
  _options?: unknown,
  fromDeploy = false
) {
  await w.step();
  if (cmd.constructor.name === 'HeadObjectCommand') {
    if (w.race !== null && !fromDeploy && ++w.race.heads >= 2) w.race.release();
    if (w.marker === null) throw notFound();
    return { ETag: w.marker.etag, LastModified: w.marker.at, Metadata: w.marker.meta };
  }
  if (w.race !== null) await w.race.held;
  const { IfMatch, IfNoneMatch, Metadata } = cmd.input as {
    IfMatch?: string;
    IfNoneMatch?: string;
    Metadata: Record<string, string>;
  };
  const ok =
    IfNoneMatch === '*'
      ? w.marker === null
      : IfMatch === undefined || (w.marker !== null && IfMatch === w.marker.etag);
  if (!ok) {
    throw Object.assign(new Error('PreconditionFailed'), {
      name: 'PreconditionFailed',
      $metadata: { httpStatusCode: 412 },
    });
  }
  w.marker = { meta: { ...Metadata }, etag: `"m${++w.markerWrites}"`, at: new Date() };
  return { ETag: w.marker.etag };
}

async function assetSend(cmd: { constructor: { name: string }; input: Record<string, unknown> }) {
  // Interleave only where another process can change the outcome.
  if (cmd.constructor.name !== 'GetCallerIdentityCommand') await w.step();
  switch (cmd.constructor.name) {
    case 'GetCallerIdentityCommand':
      return { Account: '123456789012' };
    case 'ListObjectsV2Command':
      return {
        Contents: w.asset === null ? [] : [{ Key: B, Size: 1, LastModified: w.asset.lastModified }],
      };
    case 'DeleteObjectsCommand': {
      const keys = (cmd.input['Delete'] as { Objects: { Key: string }[] }).Objects.map((o) => o.Key);
      if (keys.includes(B)) w.asset = null;
      return {};
    }
    case 'HeadObjectCommand':
      if (w.asset === null) throw notFound();
      return {};
    default:
      return {};
  }
}

const markerBackend = {
  ensureClientForBucket: async () => undefined,
  ownerParam: async () => ({}),
  s3Client: { send: markerSend },
  config: { bucket: 'cdkd-state', prefix: 'cdkd' },
};

vi.mock('../../../src/utils/logger.js', () => {
  const quiet = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...quiet, child: () => quiet }) };
});
vi.mock('../../../src/utils/role-arn.js', () => ({ applyRoleArnIfSet: async () => undefined }));
vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: function AwsClients() {
    return {
      s3: { send: assetSend, destroy: () => undefined },
      sts: { send: assetSend, destroy: () => undefined },
      destroy: () => undefined,
    };
  },
  setAwsClients: () => undefined,
  getAwsClients: () => undefined,
}));
vi.mock('@aws-sdk/client-ecr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-ecr')>();
  return {
    ...actual,
    ECRClient: function ECRClient() {
      return { send: async () => ({ imageDetails: [] }), destroy: () => undefined };
    },
  };
});
vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>();
  return {
    ...actual,
    S3Client: function S3Client() {
      return { send: assetSend, destroy: () => undefined };
    },
  };
});
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: function S3StateBackend() {
    const etag = (body: string) => `"${createHash('md5').update(body).digest('hex')}"`;
    return {
      ...markerBackend,
      destroyClient: () => undefined,
      getRawObject: async (key: string) => {
        if (key === 'cdkd-bootstrap/us-east-1.json') {
          return JSON.stringify({
            assetBucket: BUCKET,
            containerRepo: 'cdkd-repo',
            assetSupportVersion: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
          });
        }
        await w.step();
        return w.state.get(key) ?? null;
      },
      listRawKeys: async (prefix: string) => {
        if (prefix === '') await w.step();
        return [...w.state.keys()].filter((k) => k.startsWith(prefix));
      },
      listRawObjects: async (prefix: string) => {
        if (prefix === '') await w.step();
        return [...w.state.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .map(([key, body]) => ({ key, lastModified: new Date(0), size: 1, etag: etag(body) }));
      },
      deleteRawObjects: async () => undefined,
      purgeNoncurrentVersions: async () => undefined,
    };
  },
}));
vi.mock('../../../src/utils/error-handler.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/error-handler.js')>();
  return { ...actual, withErrorHandling: <A extends unknown[]>(fn: (...a: A) => unknown) => fn };
});

import { gcCommand } from '../../../src/cli/commands/gc/command.js';
import {
  GC_WINDOW_SLACK_MS,
  readGcMarkersForUsedAssets,
  settleUsedAssets,
} from '../../../src/deployment/deploy-engine/deploy-flow/used-assets-check.js';
import { FileAssetLookup } from '../../../src/assets/file-asset-lookup.js';
import { UsedAssetLedger } from '../../../src/assets/used-assets.js';

const seed = process.env['CDKD_PBT_SEED'] ? Number(process.env['CDKD_PBT_SEED']) : undefined;
const numRuns = process.env['CDKD_PBT_RUNS'] ? Number(process.env['CDKD_PBT_RUNS']) : 10000;

const stateBody = (namesB: boolean, saves: number) =>
  JSON.stringify({
    resources: namesB
      ? { Fn: { resourceType: 'AWS::Lambda::Function', properties: { Code: { S3Bucket: BUCKET, S3Key: B } } } }
      : {},
    lastModified: saves,
  });

const quiet = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };

/** Fails when B is missing at the moment the deploy reads it or names it. */
async function deploy(
  violations: string[],
  start: number,
  verify: number,
  gap: number
): Promise<void> {
  await idle(start);
  const ledger = new UsedAssetLedger(
    { assetBucket: BUCKET, containerRepo: 'cdkd-repo' },
    // Without the slack, which would hide a ledger started too late in a run this short.
    Date.now() + GC_WINDOW_SLACK_MS - 1
  );
  ledger.noteFile(BUCKET, B, 'us-east-1');
  const at = { bucket: BUCKET, key: B, region: 'us-east-1' };
  const lookup = new FileAssetLookup('123456789012', 1);
  lookup.start([at]);
  // Verifying the asset storage: the answer waits for it.
  await idle(verify);
  const known = await lookup.take(at);
  if (known === undefined) await w.step();
  if (!(known ?? w.asset !== null)) w.asset = { lastModified: new Date() };
  // Publishing the other assets: minutes between the existence check and the lock.
  await idle(gap);
  await w.step();
  w.state.set(LOCK, '{}');
  try {
    const engine = {
      options: { usedAssets: ledger },
      logger: quiet,
      stateBackend: {
        ...markerBackend,
        s3Client: { send: (cmd: Parameters<typeof markerSend>[0]) => markerSend(cmd, undefined, true) },
      },
      interrupted: false,
      interruptCause: null,
    };
    const reads = await readGcMarkersForUsedAssets(engine as never);
    if (reads !== undefined) await settleUsedAssets(engine as never, reads, {
      sleep: () => w.step(),
      exists: async () => {
        await w.step();
        return w.asset !== null;
      },
    });
    await w.step();
    if (w.asset === null) violations.push('the deploy read B after a gc deleted it');
    await w.step();
    w.state.set(STATE, stateBody(true, 1));
  } catch (error) {
    if ((error as { code?: string }).code !== 'ASSET_DELETED_BY_GC') throw error;
  } finally {
    w.state.delete(LOCK);
  }
}

async function idle(steps: number): Promise<void> {
  for (let i = 0; i < steps; i++) await w.step();
}

const gc = (start: number, olderThan: number) =>
  idle(start).then(() => gcCommand({
    stateBucket: 'cdkd-state',
    region: 'us-east-1',
    olderThan,
    dryRun: false,
    yes: true,
    verbose: false,
  }))
    .catch((error: { code?: string }) => {
      const expected = ['GC_LOCKED', 'GC_STATE_CHANGED', 'GC_CONCURRENT_RUN'];
      if (!expected.includes(error.code ?? '')) throw error;
    })
    .finally(() => w.race?.release());

describe('a deploy reusing an asset never loses it to a concurrent gc (#8870)', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));
  afterEach(() => void vi.useRealTimers());

  it('B exists whenever the deploy reads it or its state names it', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.boolean(),
        fc.array(fc.nat({ max: 24 }), { minLength: 5, maxLength: 5 }),
        // A tiny --older-than makes the deploy's own upload a candidate too.
        fc.constantFrom(30 * 24 * 60 * 60 * 1000, 1),
        // Two runs that both read the marker before either writes it: the conditional write's race.
        fc.boolean(),
        async (s, secondGc, [deployStart, verify, gap, gc1Start, gc2Start], olderThan, raced) => {
        let clock = Date.UTC(2026, 0, 1);
        vi.setSystemTime(clock);
        w.step = () =>
          s.schedule(Promise.resolve()).then(() => void vi.setSystemTime((clock += 10)));
        w.state = new Map([[STATE, stateBody(false, 0)]]);
        w.marker = null;
        w.markerWrites = 0;
        w.asset = { lastModified: new Date(0) };
        w.race = null;
        if (secondGc && raced) armRace();
        const violations: string[] = [];
        const runs = [
          deploy(violations, deployStart!, verify!, gap!),
          gc(gc1Start!, olderThan),
          ...(secondGc ? [gc(gc2Start!, olderThan)] : []),
        ];
        await s.waitFor(Promise.all(runs));
        const named = (w.state.get(STATE) ?? '').includes(B);
        if (named && w.asset === null) violations.push('state names B, which a gc deleted');
        expect(violations).toEqual([]);
        }
      ),
      { numRuns, ...(seed !== undefined && { seed }) }
    );
  }, 60_000);
});
