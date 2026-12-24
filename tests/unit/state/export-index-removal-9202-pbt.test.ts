/**
 * Property test of the real `removeStackRecord`, `ExportIndexStore` and
 * `Fn::ImportValue` over random interleavings, the twin of
 * `specs/tla/export-index-removal/CdkdExportIndexRemoval.tla`
 * (go-to-k/cdkd#9202):
 *
 *   NoSilentStaleEntry -> once the removal and every import have ended, a stack
 *     with no record has no entry, unless a warning was printed.
 *
 * Replay a failure with the `{ seed, path, endOnFailure: true }` fast-check prints.
 */
import { PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { ExportIndexStore } from '../../../src/state/export-index-store.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { removeStackRecord } from '../../../src/state/stack-record-removal.js';
import { JournalS3, type Proc } from './_journal-s3.js';

const warnings = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const l: Record<string, unknown> = {};
  Object.assign(l, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (m: string) => warnings.push(m),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  });
  return { getLogger: () => l };
});
vi.mock('../../../src/utils/aws-region-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));

const REGION = 'us-east-1';
const RECORD = `cdkd/Prod/${REGION}/state.json`;
const INDEX = `cdkd/_index/${REGION}/exports.json`;
const entry = (producerStack: string, producerRegion: string) => ({ value: 'old', producerStack, producerRegion });
const KEPT = { other: entry('Other', REGION), sameName: entry('Prod', 'eu-west-1') };

type Gate = (command: unknown) => Promise<void>;

function world(indexed: boolean) {
  let writes = 0;
  let killAt = Infinity;
  const s3 = new JournalS3((proc) => {
    if (proc.id === 'remover' && ++writes >= killAt) proc.dead = true;
  });
  const put = (key: string, body: unknown): void => {
    s3.objects.set(key, { body: JSON.stringify(body), etag: 900, lastModified: 1 });
  };
  put(RECORD, {
    version: 19,
    stackName: 'Prod',
    region: REGION,
    resources: {},
    outputs: { shared: 'old' },
    exportNames: ['shared'],
    lastModified: 1,
  });
  put(INDEX, {
    indexVersion: 1,
    region: REGION,
    exports: { ...KEPT, ...(indexed && { shared: entry('Prod', REGION) }) },
    lastModified: 1,
  });
  const open = (id: string, gate: Gate = async () => undefined) => {
    const proc: Proc = { id, dead: false, deletesFailed: 0 };
    const inner = s3.clientFor(proc);
    const client = {
      config: inner.config,
      destroy: () => undefined,
      send: async (command: unknown) => {
        await gate(command);
        return (inner.send as (c: unknown) => Promise<unknown>)(command);
      },
    } as unknown as S3Client;
    const backend = new S3StateBackend(client, { bucket: 'b', prefix: 'cdkd' });
    const index = new ExportIndexStore(client, 'b', 'cdkd', REGION, backend, { initialBackoffMs: 0 });
    return { backend, index };
  };
  return {
    s3,
    open,
    killAfter: (n: number) => (killAt = n),
    writes: () => writes,
    entries: () => (JSON.parse(s3.body(INDEX)!) as { exports: Record<string, unknown> }).exports,
  };
}

const remove = async ({ backend, index }: ReturnType<ReturnType<typeof world>['open']>): Promise<void> => {
  const { indexSettled } = await removeStackRecord(backend, index, {
    stackName: 'Prod',
    region: REGION,
    mayPublish: true,
  });
  await indexSettled;
};

const importOnce = async (
  { backend, index }: ReturnType<ReturnType<typeof world>['open']>,
  cfn?: string
): Promise<unknown> => {
  const resolver = new IntrinsicFunctionResolver(REGION, { cfnFallback: cfn !== undefined });
  vi.spyOn(resolver.cfnFallbackCache, 'lookupCfnExport').mockResolvedValue(
    cfn === undefined ? undefined : ({ value: cfn } as never)
  );
  const value = await resolver.resolve({ 'Fn::ImportValue': 'shared' }, {
    template: { Resources: {} },
    resources: {},
    stackName: 'Cons',
    stateBackend: backend,
    exportIndex: index,
  } as never);
  // The scan's write-back is not awaited by the resolver.
  for (let i = 0; i < 50; i++) await Promise.resolve();
  return value;
};

beforeEach(() => {
  warnings.length = 0;
});

describe('removing a record leaves no exports-index entry an import would trust (#9202)', () => {
  it('under every interleaving with other processes that import the export', async () => {
    let scannedDuringRemoval = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.boolean(),
        fc.integer({ min: 1, max: 2 }),
        fc.array(fc.boolean(), { maxLength: 3 }),
        async (s, indexed, consumers, failures) => {
          warnings.length = 0;
          const w = world(indexed);
          const failing = [...failures];
          const step: Gate = async () => void (await s.schedule(Promise.resolve()));
          const runs = [
            remove(
              w.open('remover', async (command) => {
                await step(command);
                if (command instanceof PutObjectCommand && command.input.Key === INDEX && failing.shift()) {
                  throw Object.assign(new Error('Access Denied'), { name: 'AccessDenied' });
                }
              })
            ),
            ...Array.from({ length: consumers }, (_, i) => importOnce(w.open(`c${i}`, step)).catch(() => undefined)),
          ];
          await s.waitFor(Promise.all(runs));
          await s.waitIdle();
          expect(w.s3.unexpected).toEqual([]);
          expect(w.s3.body(RECORD)).toBeUndefined();
          const left = w.entries();
          if (left['shared'] !== undefined) {
            expect(warnings.some((m) => m.includes('Remove them with: cdkd state orphan'))).toBe(true);
          }
          if (!indexed) scannedDuringRemoval++;
          expect(left['other']).toEqual(KEPT.other);
          expect(left['sameName']).toEqual(KEPT.sameName);
        }
      ),
      { numRuns: 400 }
    );
    expect(scannedDuringRemoval).toBeGreaterThan(50);
  }, 60_000);

  it('an import that read the record before its delete does not write the entry back after it', async () => {
    const w = world(false);
    let removed!: () => void;
    const removal = new Promise<void>((resolve) => (removed = resolve));
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const consumer = w.open('c0', async (command) => {
      if (command instanceof PutObjectCommand && command.input.Key === INDEX) {
        held();
        await removal;
      }
    });
    const settled = vi.spyOn(consumer.index, 'patchEntry');
    const value = importOnce(consumer);
    await holding;
    await remove(w.open('remover'));
    removed();
    expect(await value).toBe('old');
    await settled.mock.results[0]!.value;
    expect(w.entries()).toEqual(KEPT);
  });

  it('after a kill at any write, a missing record never leaves its entry behind', async () => {
    const whole = world(true);
    await remove(whole.open('remover'));
    const total = whole.writes();
    expect(total).toBeGreaterThanOrEqual(3);
    let recordGoneAtKill = 0;
    for (let n = 1; n <= total; n++) {
      const w = world(true);
      w.killAfter(n);
      await Promise.race([remove(w.open('remover')), new Promise((r) => setTimeout(r, 50))]);
      if (w.s3.body(RECORD) !== undefined) continue;
      recordGoneAtKill++;
      expect(w.entries(), `killed after write ${n}`).toEqual(KEPT);
    }
    expect(recordGoneAtKill).toBeGreaterThan(0);
  });

  it('the next import reads the CloudFormation export, or fails without the fallback', async () => {
    const w = world(true);
    expect(await importOnce(w.open('before'), 'new')).toBe('old');
    await remove(w.open('remover'));
    expect(await importOnce(w.open('after'), 'new')).toBe('new');
    await expect(importOnce(w.open('no-fallback'))).rejects.toThrow(/'shared' not found in any stack/);
  });
});
