/**
 * Property test of the real `executeDeployment` rolling back a failed deploy (creates, in-place
 * updates and replacements), stopped by a kill at any point of the automatic rollback, then the
 * next deploy's read `reconcileDestroyUnsettled`: the twin of
 * `specs/tla/destroy-interrupt/CdkdDestroyInterrupt.tla` for `Op = "rollback"` (go-to-k/cdkd#9242):
 *
 *   GoneRecordSuspect (CdkdDestroyInterrupt.tla) -> every record a kill left naming a resource AWS deleted is a suspect.
 *   DeployConverges (CdkdDestroyInterrupt.tla) -> after the read, every record kept with no unsettled
 *     name holds what AWS holds, so a diff against it is the diff against AWS.
 *
 * Replay a failure with the `{ seed, path, endOnFailure: true }` fast-check prints.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { replacementHarness, type Entry } from './_replacement-delete-harness.js';
import { reconcileDestroyUnsettled } from '../../../src/deployment/deploy-engine/deploy-flow/destroy-unsettled.js';
import { destroySuspectsOf } from '../../../src/state/destroy-unsettled.js';
import { unsettledPropertiesOf } from '../../../src/state/unsettled-properties.js';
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
  'provider-delete-first',
  'provider-create-first',
];

const world = fc
  .record({
    entry: fc.constantFrom<Entry>(...ENTRIES),
    replaced: fc.integer({ min: 0, max: 2 }),
    created: fc.integer({ min: 0, max: 2 }),
    updated: fc.integer({ min: 0, max: 2 }),
  })
  .filter((w) => w.replaced + w.created + w.updated > 0);

const sameValues = (recorded: Record<string, unknown>, live: Record<string, unknown>): boolean =>
  Object.entries(recorded).every(([key, value]) => JSON.stringify(live[key]) === JSON.stringify(value));

describe('a killed automatic rollback leaves the next deploy true records (CdkdDestroyInterrupt, Op = "rollback")', () => {
  it('GoneRecordSuspect and DeployConverges at every point a kill can land', async () => {
    const windows = { created: 0, replaced: 0, revert: 0 };
    await fc.assert(
      fc.asyncProperty(world, async ({ entry, replaced, created, updated }) => {
        const h = replacementHarness();
        h.otherFailsAfter = true;
        const ids = Array.from({ length: replaced }, (_, i) => `L${i}`);
        const creates = Array.from({ length: created }, (_, i) => `C${i}`);
        const inPlace = Array.from({ length: updated }, (_, i) => `U${i}`);
        await h
          .deploy({ entry, ids, creates, inPlace, noRollback: false })
          .catch(() => undefined);
        const start = h.rollbackStartedAt;
        expect(start, 'the rollback started').toBeDefined();
        for (const { body, live, values } of h.trace.slice(start)) {
          const stopped = structuredClone(body);
          const suspects = destroySuspectsOf(stopped);
          // GoneRecordSuspect
          for (const [id, record] of Object.entries(stopped.resources)) {
            if (live.has(record.physicalId)) continue;
            if (id.startsWith('C')) windows.created++;
            if (id.startsWith('L')) windows.replaced++;
            expect(suspects === 'all' || suspects?.has(id), `${id} gone, not suspect`).toBe(true);
          }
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
            new Set(['Other', ...ids, ...creates, ...inPlace])
          );
          // DeployConverges
          for (const [id, record] of Object.entries(stopped.resources)) {
            expect(live.has(record.physicalId), `${id} kept but gone`).toBe(true);
            const held = values[record.physicalId] ?? {};
            if (unsettledPropertiesOf(record).size > 0) {
              if (!sameValues(record.properties, held)) windows.revert++;
              continue;
            }
            expect(sameValues(record.properties, held), `${id} recorded unlike AWS`).toBe(true);
          }
        }
        // A clean rollback's last save leaves no mark and no unsettled key behind.
        const last = h.saves.at(-1)!;
        expect(last.destroyUnsettled, 'marker left after a clean rollback').toBeUndefined();
        for (const [id, record] of Object.entries(last.resources)) {
          expect(unsettledPropertiesOf(record).size, `${id} left unsettled`).toBe(0);
        }
      }),
      {
        seed: Number(process.env['CDKD_PBT_SEED'] ?? 9242),
        numRuns: Number(process.env['CDKD_PBT_RUNS'] ?? 40),
      }
    );
    // The kills reached a deleted created resource, a deleted new copy and an in-flight revert.
    expect(windows.created).toBeGreaterThanOrEqual(2);
    expect(windows.replaced).toBeGreaterThanOrEqual(2);
    expect(windows.revert).toBeGreaterThanOrEqual(2);
  }, 120_000);
});
