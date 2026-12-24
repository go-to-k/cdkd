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
  const patches = vi.isMockFunction(index.patchEntry)
    ? vi.mocked(index.patchEntry)
    : vi.spyOn(index, 'patchEntry');
  const value = await resolver.resolve({ 'Fn::ImportValue': 'shared' }, {
    template: { Resources: {} },
    resources: {},
    stackName: 'Cons',
    stateBackend: backend,
    exportIndex: index,
  } as never);
  // The resolver does not await the scan's write-back, nor its retries.
  await Promise.all(patches.mock.results.map((r) => r.value as Promise<boolean>));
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
        fc.boolean(),
        fc.array(fc.boolean(), { maxLength: 3 }),
        async (s, indexed, consumers, oneProcess, failures) => {
          warnings.length = 0;
          const w = world(indexed);
          const failing = [...failures];
          let injected = false;
          const step: Gate = async () => void (await s.schedule(Promise.resolve()));
          const shared = w.open('c', step);
          const runs = [
            remove(
              w.open('remover', async (command) => {
                await step(command);
                if (command instanceof PutObjectCommand && command.input.Key === INDEX && failing.shift()) {
                  injected = true;
                  throw Object.assign(new Error('Access Denied'), { name: 'AccessDenied' });
                }
              })
            ),
            ...Array.from({ length: consumers }, (_, i) => (oneProcess ? shared : w.open(`c${i}`, step))).map((c) =>
              importOnce(c).catch(() => undefined)
            ),
          ];
          await s.waitFor(Promise.all(runs));
          await s.waitIdle();
          expect(w.s3.unexpected).toEqual([]);
          expect(w.s3.body(RECORD)).toBeUndefined();
          const left = w.entries();
          if (left['shared'] !== undefined) {
            expect(injected).toBe(true);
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

  it('imports that read the record before its delete, in one process, do not write the entry back after it', async () => {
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
    const value = Promise.all([importOnce(consumer), importOnce(consumer)]);
    await holding;
    await remove(w.open('remover'));
    removed();
    expect(await value).toEqual(['old', 'old']);
    expect(w.entries()).toEqual(KEPT);
  });

  it('an import whose scan outlasts a reload by another import does not write the entry back', async () => {
    const w = world(false);
    const gate = () => {
      let open!: () => void;
      const passed = new Promise<void>((resolve) => (open = resolve));
      return { open, passed };
    };
    const [held, removed, firstDone] = [gate(), gate(), gate()];
    const consumer = w.open('c0', async (command) => {
      if (command instanceof PutObjectCommand && command.input.Key === INDEX) {
        held.open();
        await removed.passed;
      }
    });
    const read = consumer.backend.getState.bind(consumer.backend);
    let reads = 0;
    vi.spyOn(consumer.backend, 'getState').mockImplementation(async (...args) => {
      const second = ++reads === 2;
      const got = await read(...args);
      if (second) await firstDone.passed;
      return got;
    });
    const patch = vi.spyOn(consumer.index, 'patchEntry');
    const values = Promise.all([importOnce(consumer), importOnce(consumer)]);
    await held.passed;
    await remove(w.open('remover'));
    removed.open();
    await patch.mock.results[0]!.value;
    firstDone.open();
    expect(await values).toEqual(['old', 'old']);
    expect(patch).toHaveBeenCalledTimes(2);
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

  it('after a failed first pass, a stack that exports nothing still gets the second one', async () => {
    const w = world(true);
    let refuse = true;
    const { backend, index } = w.open('remover', async (command) => {
      if (refuse && command instanceof PutObjectCommand && command.input.Key === INDEX) {
        refuse = false;
        throw Object.assign(new Error('Access Denied'), { name: 'AccessDenied' });
      }
    });
    const { indexSettled } = await removeStackRecord(backend, index, {
      stackName: 'Prod',
      region: REGION,
      mayPublish: false,
    });
    await indexSettled;
    expect(w.entries()).toEqual(KEPT);
    expect(warnings).toEqual([]);
  });

  it('a rewrite that loses to another writer and has nothing to drop neither writes again nor warns', async () => {
    const w = world(false);
    let puts = 0;
    const { backend, index } = w.open('remover', async (command) => {
      if (!(command instanceof PutObjectCommand) || command.input.Key !== INDEX) return;
      puts++;
      const at = w.s3.objects.get(INDEX)!;
      w.s3.objects.set(INDEX, { ...at, etag: at.etag + 5000 });
    });
    await remove({ backend, index });
    expect(puts).toBe(1);
    expect(warnings).toEqual([]);
    expect(w.entries()).toEqual(KEPT);
  });

  it('the next import reads the CloudFormation export, or fails without the fallback', async () => {
    const w = world(true);
    expect(await importOnce(w.open('before'), 'new')).toBe('old');
    await remove(w.open('remover'));
    expect(await importOnce(w.open('after'), 'new')).toBe('new');
    await expect(importOnce(w.open('no-fallback'))).rejects.toThrow(/'shared' not found in any stack/);
  });
});
