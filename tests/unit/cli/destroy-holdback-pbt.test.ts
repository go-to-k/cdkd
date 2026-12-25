/**
 * Property test of the real `runDestroyForStack` over random acyclic
 * dependency graphs and provider outcomes, the twin of the TLA+ model
 * `specs/tla/destroy-holdback/CdkdDestroyHoldback.tla` (go-to-k/cdkd#8756,
 * recurrence of #5670):
 *
 *   NoLostDependency (CdkdDestroyHoldback.tla:93) -> a resource whose delete
 *     failed, or was skipped with `retryNeedsDependencies`, never has a
 *     transitive dependency sent a delete in the same run.
 *   NoOverHold (CdkdDestroyHoldback.tla:98) -> a resource the run did not
 *     send a delete is a transitive dependency of such a resource: a delete,
 *     or a skip without the flag, blocks nothing.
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

type Outcome = 'deleted' | 'failed' | 'skipRetry' | 'skipNoRetry';
const RETRIED: ReadonlySet<Outcome> = new Set(['failed', 'skipRetry']);

const world = fc.integer({ min: 2, max: 7 }).chain((n) =>
  fc.record({
    // deps[i] names lower indices only: acyclic by construction.
    deps: fc.tuple(
      ...Array.from({ length: n }, (_, i) =>
        fc.subarray(Array.from({ length: i }, (_, j) => j))
      )
    ),
    outcomes: fc.array(
      fc.constantFrom<Outcome>('deleted', 'failed', 'skipRetry', 'skipNoRetry'),
      { minLength: n, maxLength: n }
    ),
  })
);

const id = (i: number): string => `R${i}`;

function closure(deps: readonly (readonly number[])[], r: number): Set<number> {
  const out = new Set<number>();
  const stack = [...deps[r]!];
  while (stack.length > 0) {
    const d = stack.pop()!;
    if (out.has(d)) continue;
    out.add(d);
    stack.push(...deps[d]!);
  }
  return out;
}

describe('destroy holds what a retried delete depends on (CdkdDestroyHoldback)', () => {
  it('NoLostDependency and NoOverHold over random graphs and outcomes', async () => {
    // Reach floors, per kind of hold: a retried skip and a failure.
    let skipHoldsWithDeps = 0;
    let failureHoldsWithDeps = 0;
    await fc.assert(
      fc.asyncProperty(world, async ({ deps, outcomes }) => {
        const n = outcomes.length;
        const resources: Record<string, ResourceState> = {};
        for (let i = 0; i < n; i++) {
          resources[id(i)] = {
            physicalId: `phys-${i}`,
            resourceType: 'AWS::SSM::Parameter',
            properties: {},
            attributes: {},
            dependencies: deps[i]!.map(id),
          };
        }
        const state: StackState = {
          version: 8,
          stackName: 'PbtStack',
          region: 'us-east-1',
          resources,
          outputs: {},
          lastModified: 1,
        };
        const attempted = new Set<number>();
        const del = vi.fn(async (logicalId: string) => {
          const i = Number(logicalId.slice(1));
          attempted.add(i);
          switch (outcomes[i]!) {
            case 'failed':
              throw new Error('boom');
            case 'skipRetry':
              return { outcome: 'skipped', reason: 'retry', retryNeedsDependencies: true };
            case 'skipNoRetry':
              return { outcome: 'skipped', reason: 'unaddressable' };
            default:
              return undefined;
          }
        });
        await runDestroyForStack('PbtStack', state, {
          stateBackend: {
            saveState: vi.fn(async () => '"e"'),
            loadCreateTokenLedger: vi.fn(async () => null),
            deleteState: vi.fn(async () => undefined),
            getState: vi.fn(async () => ({ state, etag: 'e' })),
            listStacks: vi.fn(async () => []),
          } as unknown as S3StateBackend,
          lockManager: {
            acquireLock: vi.fn(async () => true),
            releaseLock: vi.fn(),
          } as unknown as LockManager,
          providerRegistry: {
            getProviderFor: () => ({ provider: { delete: del, disableOuterRetry: true } }),
          } as unknown as ProviderRegistry,
          baseAwsClients: {} as AwsClients,
          baseRegion: 'us-east-1',
          stateBucket: 'b',
          exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
          skipConfirmation: true,
          // As `cdkd destroy` / `cdkd state destroy` pass it.
          stackDestroy: true,
        });

        const holders = [...attempted].filter((r) => RETRIED.has(outcomes[r]!));
        const withDeps = (o: Outcome): boolean =>
          holders.some((r) => outcomes[r] === o && deps[r]!.length > 0);
        if (withDeps('skipRetry')) skipHoldsWithDeps++;
        if (withDeps('failed')) failureHoldsWithDeps++;
        // NoLostDependency
        for (const r of holders) {
          for (const d of closure(deps, r)) {
            expect(attempted.has(d), `${id(d)} sent a delete under retried ${id(r)}`).toBe(false);
          }
        }
        // NoOverHold
        const held = new Set(holders.flatMap((r) => [...closure(deps, r)]));
        for (let i = 0; i < n; i++) {
          if (!attempted.has(i)) {
            expect(held.has(i), `${id(i)} kept with no retried dependent`).toBe(true);
          }
        }
      }),
      {
        seed: Number(process.env['CDKD_PBT_SEED'] ?? 8756),
        numRuns: Number(process.env['CDKD_PBT_RUNS'] ?? 60),
      }
    );
    // Reach floor: the guarded shape (a retried resource with dependencies).
    expect(skipHoldsWithDeps).toBeGreaterThanOrEqual(8);
    expect(failureHoldsWithDeps).toBeGreaterThanOrEqual(8);
  }, 60_000);
});
