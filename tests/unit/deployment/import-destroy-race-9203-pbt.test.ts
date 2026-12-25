/**
 * Property test of the real `ImportProducerRecheck` against a producer destroy (go-to-k/cdkd#9203)
 * and a producer deploy that drops the export (go-to-k/cdkd#9308), every read and write
 * interleaved by fast-check's scheduler; the twin of
 * `specs/tla/import-destroy-race/CdkdImportDestroyRace.tla`:
 *
 *   CdkdImportDestroyRace.tla:205
 *
 *   NoImportOfDestroyedProducer -> a consumer deploy never succeeds holding an import of a
 *     producer the destroy deleted.
 *
 *   CdkdImportDestroyRace.tla:208
 *
 *   NoImportOfRetiredExport -> nor of an export the producer's deploy dropped.
 *
 * Replay a failure with the `{ seed, path, endOnFailure: true }` fast-check prints.
 */
import fc from 'fast-check';
import { describe, it, expect } from 'vite-plus/test';
import { ImportProducerRecheck } from '../../../src/deployment/deploy-engine/import-producer-recheck.js';
import { recordImport } from '../../../src/deployment/intrinsic-resolver/cross-stack/import-value.js';
import type { LockInfo, StackState, StateImportEntry } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

const REGION = 'us-east-1';

const stack = (over: Partial<StackState>): StackState => ({
  version: STATE_SCHEMA_VERSION_CURRENT,
  region: REGION,
  stackName: 'C',
  resources: {},
  outputs: {},
  lastModified: 0,
  ...over,
});

describe('a consumer deploy racing a producer destroy (#9203)', () => {
  it('NoImportOfDestroyedProducer (CdkdImportDestroyRace.tla)', async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.boolean(), fc.integer({ min: 1, max: 3 }), async (s, listedBefore, attempts) => {
        const step = (): Promise<void> => s.schedule(Promise.resolve());
        const w = {
          record: true as boolean,
          lock: null as LockInfo | null,
          consumerImports: listedBefore,
        };
        const destroy = async (): Promise<'destroyed' | 'refused'> => {
          await step();
          w.lock = { owner: 'd', timestamp: 0, expiresAt: Date.now() + 60_000, operation: 'destroy' };
          await step();
          const consumers = w.consumerImports;
          await step();
          if (consumers) {
            w.lock = null;
            return 'refused';
          }
          w.record = false;
          await step();
          w.lock = null;
          return 'destroyed';
        };
        const attempt = async (): Promise<'done' | 'refused' | 'unresolved'> => {
          await step();
          if (!w.record) return 'unresolved';
          const recordedImports: StateImportEntry[] = [];
          recordImport(undefined as never, { recordedImports } as never, 'X', 'P', REGION);
          await step();
          w.consumerImports = true;
          const recheck = new ImportProducerRecheck({
            stackRegion: REGION,
            lockManager: {
              getLockInfo: async () => {
                await step();
                return w.lock;
              },
              isLockExpired: (l: LockInfo) => l.expiresAt < Date.now(),
            },
            stateBackend: {
              getState: (async () => {
                await step();
                return w.record ? { state: stack({ outputs: { X: 'v' }, exportNames: ['X'] }), etag: 'e' } : null;
              }) as never,
            },
          });
          recheck.afterSave(recordedImports, (n) => n);
          try {
            await recheck.settle('C', false);
            return 'done';
          } catch {
            // The rolled-back record still lists the import.
            return 'refused';
          }
        };
        const deploy = async (): Promise<'done' | 'refused' | 'unresolved'> => {
          let outcome: 'done' | 'refused' | 'unresolved' = 'refused';
          for (let i = 0; i < attempts && outcome === 'refused'; i++) outcome = await attempt();
          return outcome;
        };
        const [p, c] = await s.waitFor(Promise.all([destroy(), deploy()]));
        expect(c === 'done' && p === 'destroyed').toBe(false);
      }),
      { numRuns: 300 }
    );
  });

  it('NoImportOfRetiredExport (CdkdImportDestroyRace.tla), against a producer deploy (#9308)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.boolean(),
        fc.integer({ min: 1, max: 3 }),
        fc.constantFrom('dropped', 'crashed'),
        async (s, listedBefore, attempts, ending) => {
          const step = (): Promise<void> => s.schedule(Promise.resolve());
          const w = {
            exported: true as boolean,
            lock: null as LockInfo | null,
            consumerImports: listedBefore,
          };
          // The order of deploy-flow.ts and plan-checks.ts#refuseInUseExports: lock, names, scan,
          // final save without the export, release.
          const deployProducer = async (): Promise<'deployed' | 'refused' | 'crashed'> => {
            await step();
            const lock: LockInfo = { owner: 'p', timestamp: 0, expiresAt: Date.now() + 60_000, operation: 'deploy' };
            w.lock = lock;
            await step();
            w.lock = { ...lock, retiringExports: ['X'] };
            await step();
            const consumers = w.consumerImports;
            await step();
            if (consumers) {
              w.lock = null;
              return 'refused';
            }
            w.exported = false;
            await step();
            // A crash leaves the lock to expire.
            w.lock = ending === 'crashed' ? { ...w.lock, expiresAt: 0 } : null;
            return ending === 'crashed' ? 'crashed' : 'deployed';
          };
          const attempt = async (): Promise<'done' | 'refused' | 'unresolved'> => {
            await step();
            if (!w.exported) return 'unresolved';
            const recordedImports: StateImportEntry[] = [];
            recordImport(undefined as never, { recordedImports } as never, 'X', 'P', REGION);
            await step();
            w.consumerImports = true;
            const recheck = new ImportProducerRecheck({
              stackRegion: REGION,
              lockManager: {
                getLockInfo: async () => {
                  await step();
                  return w.lock;
                },
                isLockExpired: (l: LockInfo) => l.expiresAt < Date.now(),
              },
              stateBackend: {
                getState: (async () => {
                  await step();
                  const exportNames = w.exported ? ['X'] : [];
                  return { state: stack({ outputs: { X: 'v' }, exportNames }), etag: 'e' };
                }) as never,
              },
            });
            recheck.afterSave(recordedImports, (n) => n);
            try {
              await recheck.settle('C', false);
              return 'done';
            } catch {
              return 'refused';
            }
          };
          const deployConsumer = async (): Promise<'done' | 'refused' | 'unresolved'> => {
            let outcome: 'done' | 'refused' | 'unresolved' = 'refused';
            for (let i = 0; i < attempts && outcome === 'refused'; i++) outcome = await attempt();
            return outcome;
          };
          const [p, c] = await s.waitFor(Promise.all([deployProducer(), deployConsumer()]));
          expect(c === 'done' && p !== 'refused' && !w.exported).toBe(false);
        }
      ),
      { numRuns: 300 }
    );
  });
});
