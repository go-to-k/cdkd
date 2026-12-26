/**
 * Property test of the real `executeDeployment` replacing resources whose old copy it deletes
 * before the successor's record is saved, stopped by a kill at any point, then the next deploy's
 * read `reconcileDestroyUnsettled` with the template change reverted: the twin of
 * `specs/tla/destroy-interrupt/CdkdDestroyInterrupt.tla` for `Op = "replace"` (go-to-k/cdkd#9227):
 *
 *   GoneRecordSuspect (CdkdDestroyInterrupt.tla:225) -> every record a kill left naming a resource AWS deleted is a suspect.
 *   DeployConverges (CdkdDestroyInterrupt.tla:230) -> after the read, every record kept names a resource AWS holds.
 *
 * Replay a failure with the `{ seed, path, endOnFailure: true }` fast-check prints.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { replacementHarness, type Entry } from './_replacement-delete-harness.js';
import { reconcileDestroyUnsettled } from '../../../src/deployment/deploy-engine/deploy-flow/destroy-unsettled.js';
import { destroySuspectsOf } from '../../../src/state/destroy-unsettled.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';

vi.mock('../../../src/utils/logger.js', () => {
  const quiet = () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => quiet(),
  });
  return { getLogger: () => quiet() };
});
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn(() => 0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn((value: unknown) => Promise.resolve(value)),
    resolveParameters: vi.fn(() => ({})),
    evaluateConditions: vi.fn(async () => ({})),
  })),
}));
vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  withResourceDeadline: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));
vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  }),
}));

const ENTRIES: Entry[] = [
  'delete-first-type',
  'create-first-inline-delete',
  'recreate-flag',
  'update-unsupported-fallback',
  'provider-delete-first',
  'provider-create-first',
];

const world = fc.record({
  entry: fc.constantFrom<Entry>(...ENTRIES),
  replaced: fc.integer({ min: 1, max: 3 }),
  createFails: fc.boolean(),
  noRollback: fc.boolean(),
});

describe('a killed replacement leaves no unmarked gone record (CdkdDestroyInterrupt, Op = "replace")', () => {
  it('GoneRecordSuspect and DeployConverges at every point a kill can land', async () => {
    const goneKept = new Map<Entry, number>();
    await fc.assert(
      fc.asyncProperty(world, async ({ entry, replaced, createFails, noRollback }) => {
        const h = replacementHarness();
        h.createFailsOnce = createFails;
        const ids = Array.from({ length: replaced }, (_, i) => `L${i}`);
        await h.deploy({ entry, ids, noRollback }).catch(() => undefined);
        // The rollback's own deletes are journaled first and outside this marker: a kill there is
        // not this model's. Its end state is.
        const start = h.rollbackStartedAt;
        const points = start === undefined ? h.trace : [...h.trace.slice(0, start), h.trace.at(-1)!];
        for (const { body, live } of points) {
          const stopped = structuredClone(body);
          // GoneRecordSuspect
          const suspects = destroySuspectsOf(stopped);
          for (const [id, record] of Object.entries(stopped.resources)) {
            if (live.has(record.physicalId)) continue;
            goneKept.set(entry, (goneKept.get(entry) ?? 0) + 1);
            expect(suspects === 'all' || suspects?.has(id), `${id} gone, not suspect`).toBe(true);
          }
          // DeployConverges: the reverted template declares every id.
          await reconcileDestroyUnsettled(
            {
              providerRegistry: {
                getProviderFor: () => ({
                  provider: {
                    readCurrentState: async (physicalId: string) =>
                      live.has(physicalId) ? {} : RESOURCE_NOT_FOUND,
                  },
                }),
                getCloudControlProvider: () => ({}),
              } as never,
              childState: async () => null,
              logger: { info: () => undefined, warn: () => undefined },
            },
            'MyStack',
            stopped,
            new Set(['Other', ...ids])
          );
          for (const [id, record] of Object.entries(stopped.resources)) {
            expect(live.has(record.physicalId), `${id} kept but gone`).toBe(true);
          }
        }
      }),
      {
        seed: Number(process.env['CDKD_PBT_SEED'] ?? 9227),
        numRuns: Number(process.env['CDKD_PBT_RUNS'] ?? 40),
      }
    );
    // Every entry point reached a kill that left a record of a gone resource, but a provider's own
    // create-first replacement, whose record names the copy before the old delete (#9386).
    for (const entry of ENTRIES) {
      if (entry === 'provider-create-first') expect(goneKept.get(entry) ?? 0, entry).toBe(0);
      else expect(goneKept.get(entry) ?? 0, entry).toBeGreaterThanOrEqual(2);
    }
  }, 120_000);
});
