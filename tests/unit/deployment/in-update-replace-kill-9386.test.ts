/**
 * go-to-k/cdkd#9386, the deploy side: a provider replacing inside its own `update()` creates the
 * copy first. The save before the old delete names the copy and lists the old resource superseded,
 * so a kill at any point leaves every live copy named, and the next deploy keeps the copy's record
 * instead of re-creating the resource over the name the copy holds.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { replacementHarness, type Harness } from './_replacement-delete-harness.js';
import { reconcileDestroyUnsettled } from '../../../src/deployment/deploy-engine/deploy-flow/destroy-unsettled.js';
import { supersededResourcesOf } from '../../../src/deployment/superseded-resources.js';
import type { StackState } from '../../../src/types/state.js';

const printed = vi.hoisted(() => ({
  info: [] as string[],
  warn: [] as string[],
}));
vi.mock('../../../src/utils/logger.js', async () => {
  const sink = (level: 'info' | 'warn') =>
    vi.fn((message: unknown) => {
      printed[level].push(String(message));
    });
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: sink('info'),
    warn: sink('warn'),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((value: unknown) => Promise.resolve(value)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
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

const named = (body: StackState): Set<string> =>
  new Set([
    ...Object.values(body.resources).map((r) => r.physicalId),
    ...supersededResourcesOf(body).map((e) => e.state.physicalId),
  ]);

async function nextDeploy(h: Harness, killed: StackState): Promise<StackState> {
  const state = structuredClone(killed);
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
    state,
    new Set(['Link', 'Other'])
  );
  return state;
}

describe("a deploy killed inside a provider's create-first replacement (#9386)", () => {
  let h: Harness;
  beforeEach(() => {
    printed.info.length = 0;
    printed.warn.length = 0;
    h = replacementHarness();
  });

  it('the body saved before the old delete names the copy and lists the old resource', async () => {
    const { state } = await h.deploy({ entry: 'provider-create-first' });
    const killed = h.atDelete.get('Link-a')!;
    expect(killed.resources['Link']!.physicalId).toBe('Link-b');
    expect(killed.resources['Link']!.properties).toMatchObject({ Side: 'b' });
    expect(killed.resources['Link']!.attributes).toStrictEqual({});
    expect(supersededResourcesOf(killed).map((e) => e.state.physicalId)).toEqual(['Link-a']);
    expect(killed.destroyUnsettled).toBeUndefined();
    expect(state.resources['Link']!.physicalId).toBe('Link-b');
    expect(supersededResourcesOf(state)).toEqual([]);
    expect(supersededResourcesOf(h.store.state!)).toEqual([]);
    expect(h.store.state!.destroyUnsettled).toBeUndefined();
  });

  it('at every point a kill can land, no record names a gone copy and the old one is listed', async () => {
    await h.deploy({ entry: 'provider-create-first' });
    let afterDelete = 0;
    for (const [i, { body, live }] of h.trace.entries()) {
      for (const [id, record] of Object.entries(body.resources)) {
        expect(live.has(record.physicalId), `point ${i}: ${id}`).toBe(true);
      }
      if (live.has('Link-a')) continue;
      afterDelete++;
      expect(body.resources['Link']!.physicalId, `point ${i}`).toBe('Link-b');
    }
    expect(afterDelete).toBeGreaterThanOrEqual(1);
    const killed = h.atDelete.get('Link-a')!;
    for (const id of ['Link-a', 'Link-b']) expect(named(killed).has(id), id).toBe(true);
  });

  it('a kill after the old delete leaves the next deploy the copy, not a re-create', async () => {
    await h.deploy({ entry: 'provider-create-first' });
    const killed = h.atDelete.get('Link-a')!;
    h.live.delete('Link-a');
    const next = await nextDeploy(h, killed);
    expect(next.resources['Link']!.physicalId).toBe('Link-b');
    expect(h.live.has('Link-b')).toBe(true);
    expect(printed.info.join('\n')).not.toContain('re-creating it');
  });

  it("a successful replacement still drops an earlier run's suspicion of the record", async () => {
    const { state } = await h.deploy({
      entry: 'provider-create-first',
      marker: { since: 1, inFlight: ['Link'], checkedAt: 2, by: 'deploy' },
    });
    expect(state.resources['Link']!.physicalId).toBe('Link-b');
    expect(state.destroyUnsettled).toBeUndefined();
  });

  it('a re-point save that does not land sends no delete and keeps the old record', async () => {
    h.failSaveWhen = (state) =>
      (state.supersededResources ?? []).some((entry) => entry.state.physicalId === 'Link-a');
    h.otherFailsAfter = true;
    await expect(h.deploy({ entry: 'provider-create-first' })).rejects.toThrow();
    expect(h.order).not.toContain('delete Link-a');
    expect(h.live.has('Link-a')).toBe(true);
    // The put-back left no entry for a later save to carry over the live old resource.
    for (const save of h.saves) {
      expect(supersededResourcesOf(save).map((e) => e.state.physicalId)).not.toContain('Link-a');
    }
  });

  it('an old delete that fails keeps the copy recorded and drops the entry, as before', async () => {
    h.deleteFails.set('Link-a', () => new Error('InternalFailure: the delete failed'));
    const { state } = await h.deploy({ entry: 'provider-create-first' });
    expect(state.resources['Link']!.physicalId).toBe('Link-b');
    expect(supersededResourcesOf(state)).toEqual([]);
  });

  it('an update() that throws after the old delete keeps the copy recorded and the old listed', async () => {
    h.throwsAfterOldDelete = true;
    await expect(h.deploy({ entry: 'provider-create-first', noRollback: true })).rejects.toThrow();
    const left = h.store.state!;
    expect(left.resources['Link']!.physicalId).toBe('Link-b');
    expect(supersededResourcesOf(left).map((e) => e.state.physicalId)).toEqual(['Link-a']);
    const ids = named(left);
    for (const id of h.live.keys()) expect(ids.has(id), id).toBe(true);
  });
});
