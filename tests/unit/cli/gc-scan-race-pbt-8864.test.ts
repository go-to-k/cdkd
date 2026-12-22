/**
 * go-to-k/cdkd#8864, the property twin of `specs/tla/gc-scan`'s `NoLiveAssetDeleted`
 * (CdkdGcScan.tla:125): whatever a deploy and `cdkd rollback` of the stack do between any two of
 * gc's (or `cdkd bootstrap --destroy`'s) backend calls, the scan either refuses or still names the
 * old asset the stack needs.
 *
 * The fake state bucket follows the model: a deploy takes the lock, saves a partial state naming
 * the new asset (the old one is then named only by the deploy in flight), and on failure writes
 * the journal naming the old one and releases the lock; a rollback takes the lock and writes
 * state naming the old asset back, deleting the journal.
 *
 * CDKD_PBT_SEED explores another seed and CDKD_PBT_RUNS sets the run count.
 */
import { createHash } from 'node:crypto';
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { scanReferencedAssets } from '../../../src/cli/commands/gc/scan.js';
import { scanStateReferences } from '../../../src/cli/commands/bootstrap-destroy.js';
import type { BootstrapMarker } from '../../../src/assets/asset-storage.js';

const seed = process.env['CDKD_PBT_SEED'] ? Number(process.env['CDKD_PBT_SEED']) : undefined;
const numRuns = process.env['CDKD_PBT_RUNS'] ? Number(process.env['CDKD_PBT_RUNS']) : 300;

const BUCKET = 'cdkd-assets-123456789012-us-east-1';
const MARKER = {
  assetBucket: BUCKET,
  containerRepo: 'cdkd-container-assets-123456789012-us-east-1',
} as BootstrapMarker;
const OLD = `${'a'.repeat(64)}.zip`;
const NEW = `${'b'.repeat(64)}.zip`;
const STATE = 'cdkd/App/us-east-1/state.json';
const JOURNAL = 'cdkd/App/us-east-1/rollback-journal.json';
const LOCK = 'cdkd/App/us-east-1/lock.json';

// The new code lives in other storage, so only the old asset's records name the cdkd bucket.
const OTHER_BUCKET = 'cdk-hnb659fds-assets-123456789012-us-east-1';
const code = (key: string) => ({
  Code: { S3Bucket: key === OLD ? BUCKET : OTHER_BUCKET, S3Key: key },
});
// Every save stamps `lastModified`, so a rewrite never reproduces an earlier body (or ETag).
const stateNaming = (key: string, lastModified: number) =>
  JSON.stringify({
    resources: { Fn: { resourceType: 'AWS::Lambda::Function', properties: code(key) } },
    lastModified,
  });
const journal = JSON.stringify({
  journalVersion: 1,
  segments: [{ operations: [{ logicalId: 'Fn', previousState: { properties: code(OLD) } }] }],
});

type Loc = 'state' | 'inflight' | 'journal';

function world(start: Loc, steps: [number, number][]) {
  let loc: Loc = start;
  let saves = 0;
  let op: 'none' | 'deploy' | 'rollback' = 'none';
  const objects: Record<string, string> = {};
  const render = () => {
    for (const k of Object.keys(objects)) delete objects[k];
    objects[STATE] = stateNaming(loc === 'state' ? OLD : NEW, saves);
    if (loc === 'journal') objects[JOURNAL] = journal;
    if (op !== 'none') objects[LOCK] = '{}';
  };
  // Each step picks one enabled transition of the model, if any.
  const step = (pick: number) => {
    const enabled: (() => void)[] = [];
    if (op === 'none' && loc === 'state') enabled.push(() => (op = 'deploy'));
    if (op === 'deploy' && loc === 'state') enabled.push(() => ((loc = 'inflight'), saves++));
    if (op === 'deploy' && loc === 'inflight') {
      enabled.push(() => ((loc = 'journal'), (op = 'none'), saves++));
    }
    if (op === 'none' && loc === 'journal') enabled.push(() => (op = 'rollback'));
    if (op === 'rollback') enabled.push(() => ((loc = 'state'), (op = 'none'), saves++));
    if (enabled.length > 0) enabled[pick % enabled.length]!();
    render();
  };
  render();
  const queue = [...steps];
  // Between calls: the next scheduled [count, pick] (0 = no step).
  const between = () => {
    const [n, pick] = queue.shift() ?? [0, 0];
    for (let i = 0; i < n; i++) step(pick + i);
  };
  const etag = (body: string) => `"${createHash('md5').update(body).digest('hex')}"`;
  return {
    store: {
      listRawKeys: vi.fn(async () => {
        const keys = Object.keys(objects);
        between();
        return keys;
      }),
      listRawObjects: vi.fn(async () => {
        const listed = Object.entries(objects).map(([key, body]) => ({
          key,
          lastModified: new Date(0),
          size: body.length,
          etag: etag(body),
        }));
        between();
        return listed;
      }),
      getRawObject: vi.fn(async (key: string) => {
        const body = objects[key] ?? null;
        between();
        return body;
      }),
    },
    lockedAtStart: () => op !== 'none',
  };
}

const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
const arbStart = fc.constantFrom<Loc>('state', 'journal');
const arbSteps = fc.array(fc.tuple(fc.nat({ max: 3 }), fc.nat({ max: 6 })), { maxLength: 8 });

describe('gc never loses an asset a deploy or rollback moves mid-scan (#8864)', () => {
  it('gc refuses or names the old asset', async () => {
    await fc.assert(
      fc.asyncProperty(arbStart, arbSteps, async (start, steps) => {
        const { store } = world(start, steps);
        const outcome = await scanReferencedAssets(store, MARKER, logger, {
          stateBucket: 'cdkd-state-123456789012',
        }).catch((e: { code?: string }) => e);
        if ('code' in outcome) expect(['GC_STATE_CHANGED', 'GC_LOCKED']).toContain(outcome.code);
        else expect((outcome as { s3Keys: Set<string> }).s3Keys.has(OLD)).toBe(true);
      }),
      { numRuns, ...(seed !== undefined && { seed }) }
    );
  });

  it('bootstrap --destroy refuses or lists the stack', async () => {
    await fc.assert(
      fc.asyncProperty(arbStart, arbSteps, async (start, steps) => {
        const { store } = world(start, steps);
        const outcome = await scanStateReferences(store, MARKER).catch(
          (e: { code?: string }) => e
        );
        if (!Array.isArray(outcome)) expect(outcome.code).toBe('ASSET_STORAGE_IN_USE');
        else expect(outcome.length).toBeGreaterThan(0);
      }),
      { numRuns, ...(seed !== undefined && { seed }) }
    );
  });
});
