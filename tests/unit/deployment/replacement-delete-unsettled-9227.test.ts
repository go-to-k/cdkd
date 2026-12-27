/**
 * go-to-k/cdkd#9227: a replacement that deletes the old resource before its successor's record is
 * saved (delete-first, `--recreate-via-*`, the update-not-supported fallback, a provider replacing
 * inside its own update) kept the old record while AWS deleted it, so a deploy killed in between
 * left state naming a gone resource, and a deploy with the template change reverted planned
 * NO_CHANGE. The deploy now saves the `destroyUnsettled` marker (`by: 'deploy'`) naming the id
 * before the old delete is sent, and the successor's save clears it.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DELETE_FIRST_TYPE,
  INLINE_DELETE_TYPE,
  PLAIN_TYPE,
  replacementHarness,
  type Entry,
  type Harness,
} from './_replacement-delete-harness.js';
import { reconcileDestroyUnsettled } from '../../../src/deployment/deploy-engine/deploy-flow/destroy-unsettled.js';
import { ReplacementDeleteMarking } from '../../../src/deployment/deploy-engine/replacement/delete-marker.js';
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

/** The next deploy's read of the body a kill left, its template declaring `Link` and `Other`. */
function nextDeployRead(h: Harness, killed: StackState): Promise<number> {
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
    killed,
    new Set(['Link', 'Other'])
  );
}

const typeOf = (entry: Entry): string =>
  entry === 'delete-first-type'
    ? DELETE_FIRST_TYPE
    : entry === 'create-first-inline-delete'
      ? INLINE_DELETE_TYPE
      : PLAIN_TYPE;

const markerSaves = (h: Harness): StackState[] =>
  h.saves.filter((s) => s.destroyUnsettled !== undefined);

const ENTRIES: Entry[] = [
  'delete-first-type',
  'create-first-inline-delete',
  'recreate-flag',
  'update-unsupported-fallback',
  'provider-delete-first',
];

describe('a replacement deleting its old resource marks it first (go-to-k/cdkd#9227)', () => {
  let h: Harness;
  beforeEach(() => {
    printed.info.length = 0;
    printed.warn.length = 0;
    h = replacementHarness();
  });

  it.each(ENTRIES)('%s: the saved body names Link before its old delete is sent', async (entry) => {
    const { state } = await h.deploy({ entry });

    expect(h.order).toContain('delete Link-a');
    const killed = h.atDelete.get('Link-a')!;
    expect(killed.resources['Link']!.physicalId).toBe('Link-a');
    expect(killed.destroyUnsettled).toMatchObject({ inFlight: ['Link'], by: 'deploy' });
    // One marker write; the successor's save clears it, and the deploy ends with none.
    expect(state.resources['Link']!.physicalId).toBe('Link-b');
    expect(state.destroyUnsettled).toBeUndefined();
    expect(h.store.state!.destroyUnsettled).toBeUndefined();
    const marked = markerSaves(h);
    expect(marked.length).toBeGreaterThanOrEqual(1);
    expect(marked.every((s) => s.resources['Link']!.physicalId === 'Link-a')).toBe(true);
  });

  it.each(ENTRIES)(
    '%s: a kill after the delete leaves the next deploy, template reverted, re-creating Link',
    async (entry) => {
      await h.deploy({ entry });
      const killed = h.atDelete.get('Link-a')!;
      h.live.delete('Link-b');

      expect(await nextDeployRead(h, killed)).toBe(1);
      expect(killed.resources['Link']).toBeUndefined();
      expect(killed.resources['Other']).toBeDefined();
      expect(printed.info).toContain(
        `Link (${typeOf(entry)}) was deleted by an earlier cdkd deploy or rollback; re-creating it.`
      );
      expect(killed.destroyUnsettled).toBeUndefined();
    }
  );

  it('a deploy without such a replacement writes no marker', async () => {
    const { state } = await h.deploy({ entry: 'in-place' });
    expect(h.order).not.toContain('delete Link-a');
    expect(markerSaves(h)).toEqual([]);
    expect(state.destroyUnsettled).toBeUndefined();
  });

  it('a held marker is kept and the replaced id joins it, then only the replaced id leaves', async () => {
    const held = { since: 1, inFlight: ['Gone'], checkedAt: 2, by: 'deploy' as const };
    const { state } = await h.deploy({ marker: held });
    expect(h.atDelete.get('Link-a')!.destroyUnsettled).toMatchObject({
      inFlight: ['Gone', 'Link'],
      by: 'deploy',
    });
    expect(state.destroyUnsettled).toEqual(held);
  });

  it("a successful replacement drops an earlier run's suspicion of the replaced record", async () => {
    const { state } = await h.deploy({
      marker: { since: 1, inFlight: ['Link'], checkedAt: 2, by: 'deploy' },
    });
    expect(state.resources['Link']!.physicalId).toBe('Link-b');
    expect(state.destroyUnsettled).toBeUndefined();
  });

  it('a re-create that fails after the old delete keeps Link marked in the failure save', async () => {
    h.createFails = true;
    await expect(h.deploy()).rejects.toThrow();
    const left = h.store.state!;
    expect(left.resources['Link']!.physicalId).toBe('Link-a');
    expect(left.destroyUnsettled).toMatchObject({ inFlight: ['Link'], by: 'deploy' });
    expect(await nextDeployRead(h, left)).toBe(1);
  });

  it('a delete AWS refused before changing anything settles the mark', async () => {
    h.deleteFails.set('Link-a', () => {
      const error = new Error('DependencyViolation: the subnet is in use');
      error.name = 'DependencyViolation';
      return error;
    });
    await expect(h.deploy()).rejects.toThrow();
    expect(h.live.has('Link-a')).toBe(true);
    expect(h.store.state!.resources['Link']!.physicalId).toBe('Link-a');
    expect(h.store.state!.destroyUnsettled).toBeUndefined();
  });

  it('an old resource its delete handed over stays alive, so the mark settles', async () => {
    h.handOver.add('Link-a');
    h.createFailsOnce = true;
    await expect(h.deploy()).rejects.toThrow();
    expect(h.live.has('Link-a')).toBe(true);
    expect(h.store.state!.resources['Link']!.physicalId).toBe('Link-a');
    expect(h.store.state!.destroyUnsettled).toBeUndefined();
  });

  it.each(['delete-first-type', 'recreate-flag', 'update-unsupported-fallback'] as const)(
    '%s: a skipped old delete, which destroyed nothing, settles the mark',
    async (entry) => {
      h.skip.add('Link-a');
      await expect(h.deploy({ entry })).rejects.toThrow();
      expect(h.live.has('Link-a')).toBe(true);
      expect(h.store.state!.resources['Link']!.physicalId).toBe('Link-a');
      expect(h.store.state!.destroyUnsettled).toBeUndefined();
    }
  );

  it('a delete that failed with an unknown outcome stays marked', async () => {
    h.deleteFails.set('Link-a', () => new Error('InternalError: try again'));
    await expect(h.deploy()).rejects.toThrow();
    expect(h.store.state!.destroyUnsettled).toMatchObject({ inFlight: ['Link'] });
  });

  it.each(ENTRIES.filter((e) => !e.startsWith('provider-create') && !e.startsWith('create-first')))(
    '%s: a marker save that fails sends no delete',
    async (entry) => {
      h.failSaveWhen = (state) => state.destroyUnsettled !== undefined;
      const error: unknown = await h.deploy({ entry }).then(
        () => undefined,
        (e: unknown) => e
      );
      expect(error).toBeDefined();
      const chain: string[] = [];
      for (let e = error; e instanceof Error; e = e.cause) chain.push(e.message);
      expect(chain.join('\n')).toContain(
        'Could not record in the state of MyStack that the replacement of Link deletes its old resource, so it was not deleted'
      );
      expect(h.order).not.toContain('delete Link-a');
      expect(h.live.has('Link-a')).toBe(true);
      expect(h.store.state!.resources['Link']!.physicalId).toBe('Link-a');
    }
  );

  it('create-first: a marker save that fails leaves the old delete to the cleanup pass', async () => {
    h.failSaveWhen = (state) => state.destroyUnsettled !== undefined;
    const { state } = await h.deploy({ entry: 'create-first-inline-delete' });
    expect(state.resources['Link']!.physicalId).toBe('Link-b');
    // The cleanup pass deletes it once the successor's record is saved.
    expect(h.atDelete.get('Link-a')!.resources['Link']!.physicalId).toBe('Link-b');
    expect(h.live.has('Link-a')).toBe(false);
    expect(markerSaves(h)).toEqual([]);
  });

  it('create-first: an old copy a failed marker save kept journals as kept, never unconfirmed', async () => {
    h.failSaveWhen = (state) => state.destroyUnsettled !== undefined;
    h.otherFailsAfter = true;
    await expect(h.deploy({ entry: 'create-first-inline-delete' })).rejects.toThrow();
    expect(h.order).not.toContain('delete Link-a');
    const op = h.journals
      .flatMap((j) => j.segments.flatMap((s) => s.operations))
      .find((o) => o.logicalId === 'Link');
    expect(op).toMatchObject({ physicalId: 'Link-b', oldResourceMaySurvive: 'kept' });
  });

  it('provider-create-first: an old copy a failed re-point save kept journals as kept', async () => {
    h.failSaveWhen = (state) =>
      (state.supersededResources ?? []).some((entry) => entry.state.physicalId === 'Link-a');
    h.otherFailsAfter = true;
    await expect(h.deploy({ entry: 'provider-create-first' })).rejects.toThrow();
    expect(h.order).not.toContain('delete Link-a');
    expect(h.live.has('Link-a')).toBe(true);
    const op = h.journals
      .flatMap((j) => j.segments.flatMap((s) => s.operations))
      .find((o) => o.logicalId === 'Link');
    expect(op).toMatchObject({ physicalId: 'Link-b', oldResourceMaySurvive: 'kept' });
  });

  it('an automatic rollback that could not take the replacement back keeps the mark', async () => {
    h.createFails = true;
    await expect(h.deploy({ noRollback: false })).rejects.toThrow();
    expect(h.live.has('Link-a')).toBe(false);
    expect(h.store.state!.resources['Link']!.physicalId).toBe('Link-a');
    expect(h.store.state!.destroyUnsettled).toMatchObject({ inFlight: ['Link'] });
  });

  it('a rollback that failed elsewhere keeps the mark of the replacement it took back', async () => {
    h.createFailsOnce = true;
    h.otherRevertFails = true;
    await expect(h.deploy({ noRollback: false })).rejects.toThrow();
    expect(h.order).toContain('create Link-a');
    expect(h.store.state!.destroyUnsettled).toMatchObject({ inFlight: ['Link'] });
  });

  it('a rollback that leaves the replacement unreverted, its old resource gone, keeps the mark', async () => {
    h.createLeavesCopyOnce = true;
    h.deleteFails.set('Link-b', () => new Error('AccessDenied: not allowed to delete'));
    await expect(h.deploy({ noRollback: false })).rejects.toThrow();
    expect(h.order).toEqual(['update other-1', 'delete Link-a', 'create Link-b', 'delete Link-b', 'update other-1']);
    expect(h.live.has('Link-a')).toBe(false);
    expect(h.store.state!.resources['Link']!.physicalId).toBe('Link-a');
    expect(h.store.state!.destroyUnsettled).toMatchObject({ inFlight: ['Link'] });
  });

  it('a clean automatic rollback of the failed replacement clears the mark', async () => {
    h.createFailsOnce = true;
    await expect(h.deploy({ noRollback: false })).rejects.toThrow();
    expect(h.order).toEqual(['update other-1', 'delete Link-a', 'create Link-b', 'create Link-a', 'update other-1']);
    expect(h.store.state!.resources['Link']!.physicalId).toBe('Link-a');
    expect(h.store.state!.destroyUnsettled).toBeUndefined();
  });
});

describe('ReplacementDeleteMarking batches its writes', () => {
  it('replacements marked before the save starts share one write', async () => {
    const host: Pick<StackState, 'destroyUnsettled'> = {};
    const written: Array<StackState['destroyUnsettled']> = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const marking = new ReplacementDeleteMarking(() => 5);
    marking.bind(
      host,
      async (onStart) => {
        await gate;
        onStart();
        written.push(structuredClone(host.destroyUnsettled));
      },
      'S'
    );
    const a = marking.beforeOldDelete('A');
    const b = marking.beforeOldDelete('B');
    release();
    await Promise.all([a, b]);
    expect(written).toEqual([
      { since: 5, inFlight: ['A', 'B'], by: 'deploy', markedAt: { A: 5, B: 5 } },
    ]);
    // Already saved: no second write.
    await marking.beforeOldDelete('A');
    expect(written).toHaveLength(1);
    // Marked after that save: one more.
    await marking.beforeOldDelete('C');
    expect(written).toHaveLength(2);
    marking.settle('A', true);
    marking.settle('B', true);
    marking.settle('C', true);
    expect(host.destroyUnsettled).toBeUndefined();
  });

  it('a failed save leaves the host marker as it was and the id unmarked', async () => {
    const held = { since: 1, inFlight: ['Gone'], by: 'deploy' as const };
    const host: Pick<StackState, 'destroyUnsettled'> = { destroyUnsettled: held };
    const marking = new ReplacementDeleteMarking(() => 5);
    marking.bind(
      host,
      async (onStart) => {
        onStart();
        throw new Error('AccessDenied');
      },
      'S'
    );
    await expect(marking.beforeOldDelete('A')).rejects.toMatchObject({
      code: 'REPLACEMENT_MARKER_UNSAVED',
    });
    expect(host.destroyUnsettled).toBe(held);
    expect([...marking.marked]).toEqual([]);
  });

  it('a marker already naming every record writes nothing', async () => {
    const all = { since: 1 };
    const host: Pick<StackState, 'destroyUnsettled'> = { destroyUnsettled: all };
    const save = vi.fn(async (onStart: () => void) => onStart());
    const marking = new ReplacementDeleteMarking(() => 5);
    marking.bind(host, save, 'S');
    await marking.beforeOldDelete('A');
    expect(save).not.toHaveBeenCalled();
    expect(host.destroyUnsettled).toBe(all);
  });

  it("a re-mark's failed save keeps the id an earlier save named", async () => {
    const host: Pick<StackState, 'destroyUnsettled'> = {};
    const gates: Array<() => void> = [];
    let calls = 0;
    const marking = new ReplacementDeleteMarking(() => 5);
    marking.bind(
      host,
      async (onStart) => {
        const n = ++calls;
        onStart();
        await new Promise<void>((resolve) => gates.push(resolve));
        if (n === 2) throw new Error('AccessDenied');
      },
      'S'
    );
    const first = marking.beforeOldDelete('A');
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    const second = marking.beforeOldDelete('A');
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    gates[0]!();
    await first;
    gates[1]!();
    // An earlier save already named A, so its delete may go.
    await second;
    expect([...marking.marked]).toEqual(['A']);
    expect(host.destroyUnsettled).toMatchObject({ inFlight: ['A'] });
  });

  it('only the ids pending when a save starts count as saved by it', async () => {
    const host: Pick<StackState, 'destroyUnsettled'> = {};
    const gates: Array<() => void> = [];
    let calls = 0;
    const marking = new ReplacementDeleteMarking(() => 5);
    marking.bind(
      host,
      async (onStart) => {
        const n = ++calls;
        onStart();
        await new Promise<void>((resolve) => gates.push(resolve));
        if (n === 2) throw new Error('AccessDenied');
      },
      'S'
    );
    const a = marking.beforeOldDelete('A');
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    const b = marking.beforeOldDelete('B');
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    gates[0]!();
    await a;
    // B's own save is still running: a second mark of B must wait for a save naming it.
    let resolved = false;
    const again = marking.beforeOldDelete('B').then(() => (resolved = true));
    await vi.waitFor(() => expect(gates).toHaveLength(3));
    expect(resolved).toBe(false);
    gates[1]!();
    await expect(b).rejects.toThrow();
    gates[2]!();
    await again;
    expect(calls).toBe(3);
    // The later save named B, so B stays marked.
    expect([...marking.marked]).toEqual(['A', 'B']);
    expect(host.destroyUnsettled).toMatchObject({ inFlight: ['A', 'B'] });
  });

  it('marks nothing when no deploy bound it', async () => {
    const marking = new ReplacementDeleteMarking();
    await marking.beforeOldDelete('A');
    expect([...marking.marked]).toEqual([]);
  });
});
