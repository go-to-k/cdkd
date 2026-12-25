/**
 * Property test of the real `executeDeployment` removal cleanup stopped by a kill or a force-quit
 * while removal deletes are in flight, or finishing, then the next deploy's read
 * `reconcileDestroyUnsettled` with every removal added back: the twin of
 * `specs/tla/destroy-interrupt/CdkdDestroyInterrupt.tla` for a deploy's removals (go-to-k/cdkd#9207):
 *
 *   GoneRecordSuspect (CdkdDestroyInterrupt.tla:225) -> every record the stopped pass left whose resource AWS deleted is a suspect.
 *   DeployConverges (CdkdDestroyInterrupt.tla:230) -> after the read, every record kept names a resource AWS still holds.
 *
 * Replay a failure with the `{ seed, path, endOnFailure: true }` fast-check prints.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { removalHarness } from './_removal-cleanup-harness.js';
import { startForceQuitFlushes } from '../../../src/deployment/force-quit-journal.js';
import { reconcileDestroyUnsettled } from '../../../src/deployment/deploy-engine/deploy-flow/destroy-unsettled.js';
import { destroySuspectsOf } from '../../../src/state/destroy-unsettled.js';
import { markNotGone } from '../../../src/provisioning/not-gone.js';
import type { StackState } from '../../../src/types/state.js';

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

/**
 * deleted: returns; sent: AWS deleted it, the call never returns; unsent: neither; abandoned: AWS
 * deletes it, the call fails without proving it gone; refused: AWS refused it.
 */
type Outcome = 'deleted' | 'sent' | 'unsent' | 'abandoned' | 'refused';

const world = fc.record({
  outcomes: fc.array(fc.constantFrom<Outcome>('deleted', 'sent', 'unsent', 'abandoned', 'refused'), {
    minLength: 1,
    maxLength: 5,
  }),
  stop: fc.constantFrom<'kill' | 'forceQuit'>('kill', 'forceQuit'),
});

const settle = () => new Promise((r) => setImmediate(r));

describe('a stopped removal pass leaves no unmarked gone record (CdkdDestroyInterrupt)', () => {
  it('GoneRecordSuspect and DeployConverges over outcomes and stops', async () => {
    let goneKept = 0;
    let goneKeptByForceQuit = 0;
    let goneKeptFinished = 0;
    let goneKeptByKill = 0;
    await fc.assert(
      fc.asyncProperty(world, async ({ outcomes, stop }) => {
        const h = removalHarness();
        const ids = outcomes.map((_, i) => `R${i}`);
        const hung: Array<() => void> = [];
        let calls = 0;
        outcomes.forEach((outcome, i) => {
          h.onDelete.set(`R${i}-1`, async () => {
            calls++;
            if (outcome === 'unsent' || outcome === 'sent') {
              if (outcome === 'sent') h.live.delete(`R${i}-1`);
              await new Promise<void>((resolve) => hung.push(resolve));
              return;
            }
            if (outcome === 'abandoned') {
              h.live.delete(`R${i}-1`);
              throw markNotGone(new Error('the delete stopped before AWS reported it gone'));
            }
            if (outcome === 'refused') throw new Error('AccessDenied: cannot delete');
          });
        });
        let finished: StackState | undefined;
        const deploying = h
          .deploy(h.makeEngine({ concurrency: 8 }), { removed: ids })
          .then((result) => (finished = result.state));
        await vi.waitFor(() => expect(calls).toBe(outcomes.length));
        for (let i = 0; i < 5; i++) await settle();
        const forced = finished === undefined && stop === 'forceQuit';
        if (forced) await startForceQuitFlushes().done;
        // A pass that ran to its end leaves what the deploy's final save writes.
        const stopped: StackState = structuredClone(finished ?? h.store.get('MyStack')!.state);
        const ranToEnd = finished !== undefined;
        for (const release of hung) release();
        await deploying;

        // GoneRecordSuspect
        const suspects = destroySuspectsOf(stopped);
        for (const id of ids) {
          if (!Object.hasOwn(stopped.resources, id) || h.live.has(`${id}-1`)) continue;
          goneKept++;
          if (forced) goneKeptByForceQuit++;
          if (ranToEnd) goneKeptFinished++;
          if (!ranToEnd && !forced) goneKeptByKill++;
          expect(suspects === 'all' || suspects?.has(id), `${id} gone, not suspect`).toBe(true);
        }
        // DeployConverges: the next template adds every removal back.
        await reconcileDestroyUnsettled(
          {
            providerRegistry: {
              getProviderFor: () => ({ provider: h.provider }),
              getCloudControlProvider: () => ({}),
            } as never,
            childState: async () => null,
            logger: { info: () => undefined, warn: () => undefined },
          },
          'MyStack',
          stopped,
          new Set(['Kept', ...ids])
        );
        for (const [id, record] of Object.entries(stopped.resources)) {
          expect(h.live.has(record.physicalId) || id === 'Kept', `${id} kept but gone`).toBe(true);
        }
      }),
      {
        seed: Number(process.env['CDKD_PBT_SEED'] ?? 9207),
        numRuns: Number(process.env['CDKD_PBT_RUNS'] ?? 60),
      }
    );
    expect(goneKept).toBeGreaterThanOrEqual(10);
    expect(goneKeptByForceQuit).toBeGreaterThanOrEqual(3);
    // An abandoned delete in a pass that ran to its end.
    expect(goneKeptFinished).toBeGreaterThanOrEqual(4);
    expect(goneKeptByKill).toBeGreaterThanOrEqual(10);
  }, 120_000);
});
