/**
 * go-to-k/cdkd#9207: a removal's record leaves state only after its delete returns, so a deploy
 * killed or force-quit during its cleanup pass kept the record of a resource AWS deleted, and a
 * deploy that added it back planned NO_CHANGE against it. The pass now saves the `destroyUnsettled`
 * marker (`by: 'deploy'`) before its first removal delete, narrows it on a force-quit, keeps a
 * delete AWS may still finish in it, and clears what it wrote when it ends; the next deploy reads
 * each suspect record first.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { removalHarness, type Harness, TYPE } from './_removal-cleanup-harness.js';
import { startForceQuitFlushes } from '../../../src/deployment/force-quit-journal.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { reconcileDestroyUnsettled } from '../../../src/deployment/deploy-engine/deploy-flow/destroy-unsettled.js';
import {
  markerAfterRemovals,
  markerWithRemovals,
  refuseDestroyUnsettledForRefactor,
} from '../../../src/state/destroy-unsettled.js';
import { NestedCleanupQueue, withNestedCleanupQueue } from '../../../src/deployment/nested-cleanup-scope.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { InterruptedWaitError } from '../../../src/provisioning/interrupt-watch.js';
import type { StackState } from '../../../src/types/state.js';

const printed = vi.hoisted(() => ({ info: [] as string[], warn: [] as string[] }));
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

/** The next deploy's read of `stopped`, its template declaring `declared`. */
function nextDeployRead(h: Harness, stopped: StackState, declared: string[]): Promise<number> {
  return reconcileDestroyUnsettled(
    {
      providerRegistry: {
        getProviderFor: () => ({ provider: h.provider }),
        getCloudControlProvider: () => ({}),
      } as never,
      childState: async () => null,
      logger: {
        info: (m: string) => printed.info.push(m),
        warn: (m: string) => printed.warn.push(m),
      },
    },
    'MyStack',
    stopped,
    new Set(declared)
  );
}

describe('a deploy killed or force-quit in its removal cleanup (go-to-k/cdkd#9207)', () => {
  let h: Harness;

  beforeEach(() => {
    vi.clearAllMocks();
    printed.info.length = 0;
    printed.warn.length = 0;
    h = removalHarness();
  });

  it('saves the marker naming the removals before the first removal delete, and clears it after', async () => {
    let atDelete: StackState | undefined;
    h.onDelete.set('Gone-1', () => {
      atDelete = structuredClone(h.store.get('MyStack')!.state);
    });

    const result = await h.deploy(h.makeEngine(), { removed: ['Gone'] });

    // What a kill -9 at the delete leaves in S3.
    expect(atDelete!.resources['Gone']?.physicalId).toBe('Gone-1');
    expect(atDelete!.destroyUnsettled).toMatchObject({ inFlight: ['Gone'], by: 'deploy' });
    // One write for it: the update's save, the marker, the save after the delete.
    expect(h.saves).toHaveLength(3);
    expect(h.saves[0]!.state.destroyUnsettled).toBeUndefined();
    expect(Object.hasOwn(result.state, 'destroyUnsettled')).toBe(false);
    expect(Object.hasOwn(result.host, 'destroyUnsettled')).toBe(false);
  });

  it('a killed pass: the next deploy, with the removal added back, re-creates the gone resource', async () => {
    let killed: StackState | undefined;
    h.onDelete.set('Gone-1', () => {
      h.live.delete('Gone-1');
      killed = structuredClone(h.store.get('MyStack')!.state);
    });
    await h.deploy(h.makeEngine(), { removed: ['Gone'] });

    await nextDeployRead(h, killed!, ['Kept', 'Gone']);

    expect(killed!.resources['Gone']).toBeUndefined();
    expect(Object.hasOwn(killed!, 'destroyUnsettled')).toBe(false);
    expect(printed.info.join('\n')).toContain(
      `Gone (${TYPE}) was deleted by an earlier cdkd deploy or rollback; re-creating it.`
    );
  });

  it('writes nothing more for a deploy whose only removal is Retain', async () => {
    await h.deploy(h.makeEngine(), { removed: ['Kept2'], records: { Kept2: { deletionPolicy: 'Retain' } } });

    expect(h.saves.some((s) => Object.hasOwn(s.state, 'destroyUnsettled'))).toBe(false);
  });

  it('a force-quit narrows the marker to the deletes that may have run', async () => {
    let release!: () => void;
    h.onDelete.set('First-1', () => new Promise<void>((resolve) => (release = resolve)));
    const deploying = h.deploy(h.makeEngine({ concurrency: 1 }), {
      removed: ['First', 'Second'],
      records: { First: { dependencies: ['Second'] } },
    });
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(h.store.get('MyStack')!.state.destroyUnsettled?.inFlight).toEqual(['First', 'Second']);

    await startForceQuitFlushes().done;

    expect(h.store.get('MyStack')!.state.destroyUnsettled).toMatchObject({
      inFlight: ['First'],
      by: 'deploy',
    });
    release();
    const result = await deploying;
    expect(result.state.resources['Second']?.physicalId).toBe('Second-1');
    expect(Object.hasOwn(result.state, 'destroyUnsettled')).toBe(false);
  });

  it('keeps a removal whose delete AWS may still finish in the marker the deploy saves', async () => {
    vi.mocked(withResourceDeadline).mockImplementation(async (operation, opts) => {
      const fired = opts.onTimeout(1_000) as Error & { logicalId?: string };
      if (fired.logicalId !== 'Gone') return operation();
      void operation().catch(() => undefined);
      throw fired;
    });
    h.onDelete.set('Gone-1', () => new Promise(() => undefined));

    const result = await h.deploy(h.makeEngine({ wait: { timeoutMs: 20, pollMs: 5 } }), {
      removed: ['Gone'],
    });

    expect(result.state.resources['Gone']?.physicalId).toBe('Gone-1');
    expect(result.state.destroyUnsettled).toMatchObject({ inFlight: ['Gone'], by: 'deploy' });
  });

  it('keeps a removal whose delete a first Ctrl-C cut short in the marker the deploy saves', async () => {
    const engine = h.makeEngine();
    h.onDelete.set('Gone-1', () => {
      h.live.delete('Gone-1');
      engine.interrupted = true;
      engine.interruptCause = 'user';
      throw new Error('the wait for the delete was interrupted');
    });

    const result = await h.deploy(engine, { removed: ['Gone'] });

    expect(result.state.resources['Gone']?.physicalId).toBe('Gone-1');
    expect(result.state.destroyUnsettled).toMatchObject({ inFlight: ['Gone'], by: 'deploy' });
  });

  it('keeps a removal whose delete wait was interrupted, with no engine interrupt set', async () => {
    h.onDelete.set('Gone-1', () => {
      h.live.delete('Gone-1');
      throw new InterruptedWaitError('Gone delete');
    });

    const result = await h.deploy(h.makeEngine(), { removed: ['Gone'] });

    expect(result.state.resources['Gone']?.physicalId).toBe('Gone-1');
    expect(result.state.destroyUnsettled).toMatchObject({ inFlight: ['Gone'], by: 'deploy' });
  });

  it('clears the marker over a removal whose delete AWS refused', async () => {
    h.onDelete.set('Gone-1', () => {
      throw new Error('AccessDenied: cannot delete Gone-1');
    });

    const result = await h.deploy(h.makeEngine(), { removed: ['Gone'] });

    expect(result.state.resources['Gone']?.physicalId).toBe('Gone-1');
    expect(Object.hasOwn(result.state, 'destroyUnsettled')).toBe(false);
  });

  it('sends no removal delete when the marker cannot be saved', async () => {
    h.failSaveWhen = (state) => state.destroyUnsettled !== undefined;

    const result = await h.deploy(h.makeEngine(), { removed: ['Gone'] });

    expect(h.order.filter((e) => e.startsWith('delete'))).toEqual([]);
    expect(result.actualCounts['deleteSkipped']).toBe(1);
    expect(result.state.resources['Gone']?.physicalId).toBe('Gone-1');
    expect(Object.hasOwn(result.state, 'destroyUnsettled')).toBe(false);
    expect(printed.warn.join('\n')).toContain(
      "Could not record in the state of MyStack that its removed resources are being deleted, so its 1 removed resource(s) were not deleted"
    );
  });

  it("joins a held destroy marker's suspects and puts that marker back once the pass ends", async () => {
    const prior = { since: 1, inFlight: ['Kept'], checkedAt: 2 };
    let atDelete: StackState | undefined;
    h.onDelete.set('Gone-1', () => {
      atDelete = structuredClone(h.store.get('MyStack')!.state);
    });

    const result = await h.deploy(h.makeEngine(), { removed: ['Gone'], marker: prior });

    expect(atDelete!.destroyUnsettled!.inFlight).toEqual(['Gone', 'Kept']);
    expect(atDelete!.destroyUnsettled!.by).toBeUndefined();
    expect(atDelete!.destroyUnsettled!.checkedAt).toBeUndefined();
    expect(result.state.destroyUnsettled).toEqual(prior);
  });

  it("a nested child's queued pass marks its own state before the delete and clears it after", async () => {
    const queue = new NestedCleanupQueue();
    const engine = h.makeEngine({ nested: true });
    const result = await withNestedCleanupQueue(queue, () =>
      h.deploy(engine, { stackName: 'Root~Child', removed: ['Gone'] })
    );
    h.store.set('Root~Child', { state: structuredClone(result.state), etag: 'child-final' });
    let atDelete: StackState | undefined;
    h.onDelete.set('Gone-1', () => {
      atDelete = structuredClone(h.store.get('Root~Child')!.state);
    });

    await queue.runAll({ interrupted: () => false }, { info: vi.fn(), warn: vi.fn() }, 4);

    expect(atDelete!.resources['Gone']?.physicalId).toBe('Gone-1');
    expect(atDelete!.destroyUnsettled).toMatchObject({ inFlight: ['Gone'], by: 'deploy' });
    const final = h.store.get('Root~Child')!.state;
    expect(final.resources['Gone']).toBeUndefined();
    expect(Object.hasOwn(final, 'destroyUnsettled')).toBe(false);
  });
});

describe("a nested child's queued pass whose marker cannot be saved (go-to-k/cdkd#9207)", () => {
  it('sends no removal delete and counts the removal kept', async () => {
    printed.warn.length = 0;
    const h = removalHarness();
    const queue = new NestedCleanupQueue();
    const result = await withNestedCleanupQueue(queue, () =>
      h.deploy(h.makeEngine({ nested: true }), { stackName: 'Root~Child', removed: ['Gone'] })
    );
    h.store.set('Root~Child', { state: structuredClone(result.state), etag: 'child-final' });
    h.failSaveWhen = (state) => state.destroyUnsettled !== undefined;

    const outcome = await queue.runAll({ interrupted: () => false }, { info: vi.fn(), warn: vi.fn() }, 4);

    expect(h.order.filter((e) => e.startsWith('delete'))).toEqual([]);
    expect(outcome.deleteSkipped).toBe(1);
    expect(h.store.get('Root~Child')!.state.resources['Gone']?.physicalId).toBe('Gone-1');
    expect(printed.warn.join('\n')).toContain('so its 1 removed resource(s) were not deleted');
  });
});

describe("the next deploy's read of a deploy's marker (go-to-k/cdkd#9207)", () => {
  let h: Harness;
  beforeEach(() => {
    vi.clearAllMocks();
    printed.info.length = 0;
    printed.warn.length = 0;
    h = removalHarness();
  });

  const stopped = (): StackState =>
    ({
      version: 13,
      stackName: 'MyStack',
      region: 'us-east-1',
      resources: {
        Hook: { physicalId: 'h-1', resourceType: 'Custom::Hook', properties: {}, dependencies: [] },
      },
      outputs: {},
      destroyUnsettled: { since: Date.now(), inFlight: ['Hook'], by: 'deploy' },
      lastModified: 0,
    }) as unknown as StackState;

  it('an unreadable suspect the template still removes refuses nothing and stays suspect', async () => {
    const state = stopped();
    await nextDeployRead(h, state, ['Kept']);

    expect(state.resources['Hook']).toBeDefined();
    expect(state.destroyUnsettled).toMatchObject({ inFlight: ['Hook'], by: 'deploy' });
    expect(printed.warn.join('\n')).toContain(
      '1 resource(s) an earlier cdkd deploy or rollback of MyStack may still be deleting were not confirmed gone from AWS'
    );
  });

  it('a suspect read present is said to still exist', async () => {
    const state = stopped();
    state.resources['Hook'] = { ...state.resources['Hook']!, resourceType: TYPE };
    vi.mocked(h.provider.readCurrentState!).mockResolvedValueOnce({ Name: 'h-1' });
    await nextDeployRead(h, state, ['Kept', 'Hook']);

    expect(printed.warn.join('\n')).toContain('may still be deleting still exist in AWS');
  });

  it('an unreadable suspect the template declares refuses, naming the deploy and no destroy', async () => {
    const refusal = nextDeployRead(h, stopped(), ['Kept', 'Hook']);

    await expect(refusal).rejects.toMatchObject({ code: 'DEPLOY_DESTROY_UNSETTLED_UNREADABLE' });
    const message = String(((await refusal.catch((e: unknown) => e)) as Error).message);
    expect(message).toContain('The last cdkd deploy or rollback of MyStack did not confirm deleting the resources it removed');
    expect(message).not.toContain('cdkd destroy');
  });

  it('a gone suspect the template still removes is dropped without a re-create', async () => {
    const state = stopped();
    state.resources['Hook'] = { ...state.resources['Hook']!, resourceType: TYPE };
    vi.mocked(h.provider.readCurrentState!).mockResolvedValueOnce(RESOURCE_NOT_FOUND);
    await nextDeployRead(h, state, ['Kept']);

    expect(state.resources['Hook']).toBeUndefined();
    expect(printed.info.join('\n')).toContain('was deleted by an earlier cdkd deploy or rollback; dropping its record.');
  });

  it("a refactor refuses with the deploy's wording", () => {
    expect(() => refuseDestroyUnsettledForRefactor(stopped(), 'MyStack')).toThrow(
      /The last cdkd deploy or rollback of MyStack did not confirm deleting the resources it removed from its template, replaced or rolled back, so its state may name resources that it deleted/
    );
    expect(() => refuseDestroyUnsettledForRefactor(stopped(), 'MyStack')).not.toThrow(/cdkd destroy/);
  });
});

describe('markerWithRemovals / markerAfterRemovals (go-to-k/cdkd#9207)', () => {
  it('adds the removals to no marker, a checked one, and leaves an all-suspect one', () => {
    expect(markerWithRemovals(undefined, ['B', 'A'], 5)).toEqual({
      since: 5,
      inFlight: ['A', 'B'],
      by: 'deploy',
      markedAt: { A: 5, B: 5 },
    });
    expect(markerWithRemovals({ since: 1, inFlight: ['A'], checkedAt: 2 }, ['B'], 5)).toEqual({
      since: 5,
      inFlight: ['A', 'B'],
      markedAt: { B: 5 },
    });
    expect(markerWithRemovals({ since: 1 }, ['B'], 5)).toBeUndefined();
    expect(markerWithRemovals(null as never, ['B'], 5)).toBeUndefined();
  });

  it('keeps only suspects whose record is kept, and adds the deletes that may still run', () => {
    const resources = { A: {}, C: {} };
    expect(markerAfterRemovals(undefined, [], resources, 9)).toBeUndefined();
    expect(markerAfterRemovals(undefined, ['C', 'D'], resources, 9)).toEqual({
      since: 9,
      inFlight: ['C'],
      by: 'deploy',
      markedAt: { C: 9 },
    });
    const prior = { since: 1, inFlight: ['A', 'B'], checkedAt: 2 };
    expect(markerAfterRemovals(prior, [], resources, 9)).toEqual({ since: 1, inFlight: ['A'], checkedAt: 2 });
    expect(markerAfterRemovals(prior, ['C'], resources, 9)).toEqual({
      since: 9,
      inFlight: ['A', 'C'],
      markedAt: { C: 9 },
    });
    expect(markerAfterRemovals({ since: 1 }, ['C'], resources, 9)).toEqual({ since: 1 });
  });

  // go-to-k/cdkd#9464: a rollback re-run settles only a delete sent before its segment.
  it('stamps a suspect the pass deletes again, keeping the marker\'s since', () => {
    const held = { since: 1, inFlight: ['A', 'B'], by: 'deploy' as const, markedAt: { A: 1, B: 1 } };
    expect(markerAfterRemovals(held, ['A'], { A: {}, B: {} }, 9)).toEqual({
      since: 1,
      inFlight: ['A', 'B'],
      by: 'deploy',
      markedAt: { A: 9, B: 1 },
    });
  });
});
