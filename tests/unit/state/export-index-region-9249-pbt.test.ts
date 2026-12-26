/**
 * Property test of the real `ExportIndexStore`, `S3StateBackend` and `Fn::ImportValue` over random
 * publish orders, the twin of `specs/tla/export-index-region/CdkdExportIndexRegion.tla`
 * (go-to-k/cdkd#9249):
 *
 *   BindsOwnRegion -> an import binds the consumer region's producer whenever that region has
 *     published the name, whichever producer the index kept and whatever its stack name.
 *
 * One process, as `cdkd deploy '**'`: producers and the consumer share one store, and a producer
 * may publish again. Replay a failure
 * with the `{ seed, path, endOnFailure: true }` fast-check prints.
 */
import type { S3Client } from '@aws-sdk/client-s3';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vite-plus/test';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { ExportIndexStore } from '../../../src/state/export-index-store.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { JournalS3, type Proc } from './_journal-s3.js';

vi.mock('../../../src/utils/aws-region-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));

const HOME = 'us-east-1';
const AWAY = 'eu-west-1';
const EXPORT = 'VpcId';
const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 9249);
const RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 300);

type Op = 'home' | 'away' | 'import';

function world(homeName: string, indexed: boolean) {
  const s3 = new JournalS3(() => undefined);
  const put = (key: string, body: unknown): void => {
    s3.objects.set(key, { body: JSON.stringify(body), etag: 900, lastModified: 1 });
  };
  const record = (stackName: string, region: string, outputs: Record<string, unknown>): void =>
    put(`cdkd/${stackName}/${region}/state.json`, {
      version: 19,
      stackName,
      region,
      resources: {},
      outputs,
      exportNames: Object.keys(outputs),
      lastModified: 1,
    });
  record('Unrelated', HOME, { Other: 'x' });
  if (indexed) {
    put(`cdkd/_index/${HOME}/exports.json`, { indexVersion: 1, region: HOME, exports: {}, lastModified: 1 });
  }
  const proc: Proc = { id: 'run', dead: false, deletesFailed: 0 };
  const inner = s3.clientFor(proc);
  const client = { config: inner.config, destroy: () => undefined, send: inner.send.bind(inner) } as unknown as S3Client;
  const backend = new S3StateBackend(client, { bucket: 'b', prefix: 'cdkd' });
  const index = new ExportIndexStore(client, 'b', 'cdkd', HOME, backend, { initialBackoffMs: 0 });
  const publish = async (stackName: string, region: string, value: string): Promise<void> => {
    record(stackName, region, { [EXPORT]: value });
    await index.updateForStack(stackName, region, { [EXPORT]: value });
  };
  return {
    s3,
    home: () => publish(homeName, HOME, 'home-vpc'),
    away: () => publish('Net', AWAY, 'away-vpc'),
    importOnce: async (): Promise<unknown> => {
      const resolver = new IntrinsicFunctionResolver(HOME, { cfnFallback: false });
      try {
        return await resolver.resolve({ 'Fn::ImportValue': EXPORT }, {
          template: { Resources: {} },
          resources: {},
          stackName: 'App',
          stateBackend: backend,
          exportIndex: index,
        } as never);
      } catch {
        return 'none';
      }
    },
  };
}

describe('an import binds its own region producer under every publish order (#9249)', () => {
  it('BindsOwnRegion', async () => {
    let awayLastBesideHome = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('Net', 'UsNet'),
        fc.boolean(),
        fc.array(fc.constantFrom<Op>('home', 'away'), { maxLength: 4 }),
        fc.array(fc.nat({ max: 2 }), { minLength: 1, maxLength: 3 }),
        async (homeName, indexed, publishes, importsAt) => {
          const w = world(homeName, indexed);
          const ops: Op[] = [...publishes];
          for (const at of importsAt) ops.splice(Math.min(at, ops.length), 0, 'import');
          ops.push('import');
          const published = new Set<Op>();
          let lastPublish: Op | undefined;
          for (const op of ops) {
            if (op !== 'import') {
              await w[op]();
              published.add(op);
              lastPublish = op;
              continue;
            }
            const expected = published.has('home') ? 'home-vpc' : published.has('away') ? 'away-vpc' : 'none';
            if (published.has('home') && lastPublish === 'away') awayLastBesideHome++;
            expect(await w.importOnce()).toBe(expected);
          }
          expect(w.s3.unexpected).toEqual([]);
        }
      ),
      { numRuns: RUNS, seed: SEED }
    );
    expect(awayLastBesideHome).toBeGreaterThan(20);
  }, 60_000);
});
