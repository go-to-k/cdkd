/**
 * Property test of the real `runDestroyForStack` stopped by a kill or a
 * force-quit while deletes are in flight, then the real deploy read
 * `reconcileDestroyUnsettled`, the twin of the TLA+ model
 * `specs/tla/destroy-interrupt/CdkdDestroyInterrupt.tla` (go-to-k/cdkd#9194):
 *
 *   GoneRecordSuspect (CdkdDestroyInterrupt.tla:225) -> every record the
 *     stopped destroy left whose resource AWS deleted is a suspect.
 *   DeployConverges (CdkdDestroyInterrupt.tla:230) -> after the deploy's read,
 *     every record it keeps names a resource AWS still holds.
 *
 * Replay a failure with the `{ seed, path, endOnFailure: true }` fast-check
 * prints, pasted into the `fc.assert` parameters below.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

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
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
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

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { reconcileDestroyUnsettled } from '../../../src/deployment/deploy-engine/deploy-flow/destroy-unsettled.js';
import { destroySuspectsOf } from '../../../src/state/destroy-unsettled.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';

/** deleted: returns; sent: AWS deleted it, the call never returns; unsent: neither. */
type Outcome = 'deleted' | 'sent' | 'unsent';

const world = fc.record({
  outcomes: fc.array(fc.constantFrom<Outcome>('deleted', 'sent', 'unsent'), {
    minLength: 1,
    maxLength: 6,
  }),
  stop: fc.constantFrom<'kill' | 'forceQuit'>('kill', 'forceQuit'),
});

const settle = () => new Promise((r) => setImmediate(r));

describe('a stopped destroy leaves no unmarked gone record (CdkdDestroyInterrupt)', () => {
  it('GoneRecordSuspect and DeployConverges over outcomes and stops', async () => {
    let goneKept = 0;
    let goneKeptByForceQuit = 0;
    let forceQuits = 0;
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as unknown as typeof process.exit);
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((() => true) as typeof process.stderr.write);
    const before = [...process.listeners('SIGINT')];
    try {
      await fc.assert(
        fc.asyncProperty(world, async ({ outcomes, stop }) => {
          exitSpy.mockClear();
          const live = new Set(outcomes.map((_, i) => `R${i}`));
          const resources: Record<string, ResourceState> = {};
          for (const id of live) {
            resources[id] = {
              physicalId: id,
              resourceType: 'AWS::SSM::Parameter',
              properties: {},
              attributes: {},
              dependencies: [],
            };
          }
          const state: StackState = {
            version: 19,
            stackName: 'P',
            region: 'us-east-1',
            resources,
            outputs: {},
            lastModified: 1,
          };
          let lastSaved: StackState | undefined;
          let calls = 0;
          const del = vi.fn(async (logicalId: string) => {
            calls++;
            const o = outcomes[Number(logicalId.slice(1))]!;
            if (o === 'unsent') return new Promise(() => undefined);
            live.delete(logicalId);
            if (o === 'sent') return new Promise(() => undefined);
            return undefined;
          });
          void runDestroyForStack('P', state, {
            stateBackend: {
              saveState: vi.fn(async (_s: string, _r: string, body: StackState) => {
                lastSaved = structuredClone(body);
                return '"e"';
              }),
              loadCreateTokenLedger: vi.fn(async () => null),
              deleteState: vi.fn(async () => {
                lastSaved = undefined;
              }),
              getState: vi.fn(async () => ({ state, etag: 'e' })),
              listStacks: vi.fn(async () => []),
            } as unknown as S3StateBackend,
            lockManager: {
              acquireLock: vi.fn(async () => true),
              releaseLock: vi.fn(async () => undefined),
            } as unknown as LockManager,
            providerRegistry: {
              getProviderFor: () => ({ provider: { delete: del, disableOuterRetry: true } }),
            } as unknown as ProviderRegistry,
            baseAwsClients: {} as AwsClients,
            baseRegion: 'us-east-1',
            stateBucket: 'b',
            skipConfirmation: true,
            exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
            stackDestroy: true,
          });
          await vi.waitFor(() => expect(calls).toBe(outcomes.length));
          for (let i = 0; i < 5; i++) await settle();
          const handlers = process.listeners('SIGINT').filter((l) => !before.includes(l));
          const forced = stop === 'forceQuit' && handlers.length > 0;
          if (forced) {
            forceQuits++;
            for (const l of handlers) (l as () => void)();
            for (const l of handlers) (l as () => void)();
            await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled());
          }
          for (const l of handlers) process.removeListener('SIGINT', l as () => void);
          if (lastSaved === undefined) return;
          const stopped: StackState = lastSaved;
          // GoneRecordSuspect
          const suspects = destroySuspectsOf(stopped);
          for (const id of Object.keys(stopped.resources)) {
            if (live.has(id)) continue;
            goneKept++;
            if (forced) goneKeptByForceQuit++;
            expect(suspects === 'all' || suspects?.has(id), `${id} gone, not suspect`).toBe(true);
          }
          // DeployConverges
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
            'P',
            stopped
          );
          for (const id of Object.keys(stopped.resources)) {
            expect(live.has(id), `${id} kept but gone`).toBe(true);
          }
          // A record AWS still reports may still be deleting: it stays suspect for the next deploy.
          for (const id of stopped.destroyUnsettled?.inFlight ?? []) {
            expect(live.has(id), `${id} kept suspect but gone`).toBe(true);
          }
        }),
        {
          seed: Number(process.env['CDKD_PBT_SEED'] ?? 9194),
          numRuns: Number(process.env['CDKD_PBT_RUNS'] ?? 40),
        }
      );
    } finally {
      exitSpy.mockRestore();
      stderrSpy.mockRestore();
    }
    // Reach floors: the guarded shape under each stop.
    expect(goneKept).toBeGreaterThanOrEqual(8);
    // Under a kill the last save is the all-suspect marker: the force-quit's narrowed one needs its own.
    expect(goneKeptByForceQuit).toBeGreaterThanOrEqual(4);
    expect(forceQuits).toBeGreaterThanOrEqual(8);
  }, 120_000);
});
