/**
 * go-to-k/cdkd#9194: `cdkd destroy` records `destroyUnsettled` before its
 * first delete, so a killed run leaves every record suspect; a force-quit
 * narrows it to the deletes in flight; a run that finishes clears it, except
 * for a record AWS may still delete and one an earlier interrupted destroy left
 * suspect that this run did not settle. Harness from
 * `destroy-holdback-pbt.test.ts`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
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
import { markNotGone } from '../../../src/provisioning/not-gone.js';
import { ResourceTimeoutError } from '../../../src/utils/error-handler.js';
import { registeredForceQuitFlushCount } from '../../../src/deployment/force-quit-journal.js';

const rec = (patch: Partial<ResourceState> = {}): ResourceState => ({
  physicalId: 'phys',
  resourceType: 'AWS::SSM::Parameter',
  properties: {},
  attributes: {},
  dependencies: [],
  ...patch,
});

function stackState(
  resources: Record<string, ResourceState>,
  patch: Partial<StackState> = {}
): StackState {
  return {
    version: 19,
    stackName: 'S',
    region: 'us-east-1',
    resources,
    outputs: {},
    lastModified: 1,
    ...patch,
  };
}

type Del = (logicalId: string) => Promise<unknown>;

function run(
  state: StackState,
  del: Del,
  failSave = false,
  onDeleteState: () => void = () => undefined,
  gateSave: (body: StackState) => Promise<void> | undefined = () => undefined
) {
  const log: string[] = [];
  const saved: StackState[] = [];
  const saveState = vi.fn(async (_s: string, _r: string, body: StackState) => {
    if (failSave) throw new Error('SlowDown');
    const copy = structuredClone(body);
    await gateSave(copy);
    saved.push(copy);
    log.push(`save:${copy.destroyUnsettled === undefined ? '-' : JSON.stringify(copy.destroyUnsettled.inFlight ?? 'all')}`);
    return '"e"';
  });
  const deleteState = vi.fn(async () => {
    onDeleteState();
    log.push('deleteState');
  });
  const provider = {
    disableOuterRetry: true,
    delete: vi.fn(async (logicalId: string) => {
      log.push(`delete:${logicalId}`);
      return del(logicalId);
    }),
  };
  const removeStack = vi.fn(async () => ({ ok: true, heldIn: [] }));
  const done = runDestroyForStack('S', state, {
    stateBackend: {
      saveState,
      loadCreateTokenLedger: vi.fn(async () => null),
      deleteState,
      getState: vi.fn(async () => ({ state, etag: 'e' })),
      listStacks: vi.fn(async () => []),
    } as unknown as S3StateBackend,
    lockManager: {
      acquireLock: vi.fn(async () => true),
      releaseLock: vi.fn(async () => undefined),
    } as unknown as LockManager,
    providerRegistry: {
      getProviderFor: () => ({ provider }),
    } as unknown as ProviderRegistry,
    baseAwsClients: {} as AwsClients,
    baseRegion: 'us-east-1',
    stateBucket: 'b',
    skipConfirmation: true,
    exportIndexStore: { removeStack } as never,
    stackDestroy: true,
  });
  return { done, log, saved, deleteState, provider, removeStack };
}

const markerOf = (s: StackState | undefined) => s?.destroyUnsettled;

describe('destroy records destroyUnsettled (go-to-k/cdkd#9194)', () => {
  let before: readonly unknown[];
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    before = [...process.listeners('SIGINT')];
    exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as unknown as typeof process.exit);
    stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((() => true) as typeof process.stderr.write);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    stderrSpy.mockRestore();
    for (const l of process.listeners('SIGINT')) {
      if (!before.includes(l)) process.removeListener('SIGINT', l as () => void);
    }
  });

  const signal = (): void => {
    for (const l of process.listeners('SIGINT').filter((x) => !before.includes(x))) {
      (l as () => void)();
    }
  };

  it('saves the marker before the first delete, and a destroy that deletes everything drops the record', async () => {
    const { done, log, deleteState } = run(stackState({ A: rec(), B: rec() }), async () => undefined);
    await done;
    expect(registeredForceQuitFlushCount()).toBe(0);
    expect(log[0]).toBe('save:"all"');
    expect(log.indexOf('save:"all"')).toBeLessThan(log.findIndex((e) => e.startsWith('delete:')));
    expect(deleteState).toHaveBeenCalled();
  });

  it('a marker save that fails stops the destroy before any delete', async () => {
    const { done, provider } = run(stackState({ A: rec() }), async () => undefined, true);
    const outcome = await done.then(
      (result) => ({ result }),
      (error: unknown) => ({ error })
    );
    expect(provider.delete).not.toHaveBeenCalled();
    expect('error' in outcome && String(outcome.error)).toContain('nothing was deleted');
  });

  it('a preserved destroy that finished clears the marker on its last save', async () => {
    const { done, saved } = run(stackState({ A: rec(), B: rec() }), async (id) => {
      if (id === 'A') throw new Error('AccessDenied');
      return undefined;
    });
    await done;
    expect(markerOf(saved[0])).toEqual({ since: expect.any(Number) });
    expect(Object.keys(saved.at(-1)!.resources)).toEqual(['A']);
    expect(Object.hasOwn(saved.at(-1)!, 'destroyUnsettled')).toBe(false);
  });

  it('a delete stopped at its --resource-timeout keeps its record suspect', async () => {
    const { done, saved } = run(stackState({ A: rec(), B: rec() }), async (id) => {
      if (id === 'A') throw new ResourceTimeoutError('A', 'AWS::SSM::Parameter', 'us-east-1', 10, 'DELETE', 5);
      return undefined;
    });
    await done;
    expect(markerOf(saved.at(-1))?.inFlight).toEqual(['A']);
  });

  it('a force-quit while the state is being deleted writes no record back', async () => {
    const { done, saved, log } = run(stackState({ A: rec() }), async () => undefined, false, () => {
      signal();
      signal();
    });
    await done;
    expect(log.at(-1)).toBe('deleteState');
    expect(saved.every((s) => Object.keys(s.resources).length > 0 || s.destroyUnsettled !== undefined)).toBe(true);
    expect(log.filter((e) => e.startsWith('save:')).length).toBe(saved.length);
    expect(log.lastIndexOf('deleteState')).toBeGreaterThan(log.findLastIndex((e) => e.startsWith('save:')));
  });

  it('a force-quit flush already sent lands before the state is deleted', async () => {
    const state = stackState({ A: rec() });
    const log: string[] = [];
    const held: Array<() => void> = [];
    let calls = 0;
    const saveState = vi.fn(async () => {
      const n = ++calls;
      log.push(`save${n}`);
      // #2 is A's per-delete save, #3 the force-quit flush.
      if (n >= 2) await new Promise<void>((resolve) => held.push(resolve));
      log.push(`saved${n}`);
      return '"e"';
    });
    const done = runDestroyForStack('S', state, {
      stateBackend: {
        saveState,
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState: vi.fn(async () => {
          log.push('deleteState');
        }),
        getState: vi.fn(async () => ({ state, etag: 'e' })),
        listStacks: vi.fn(async () => []),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock: vi.fn(async () => true),
        releaseLock: vi.fn(async () => undefined),
      } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { disableOuterRetry: true, delete: vi.fn(async () => undefined) } }),
      } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: 'us-east-1',
      stateBucket: 'b',
      skipConfirmation: true,
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
      stackDestroy: true,
    });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    signal();
    signal();
    await vi.waitFor(() => expect(held).toHaveLength(2));
    held[0]!();
    await new Promise((r) => setTimeout(r, 20));
    expect(log).not.toContain('deleteState');
    held[1]!();
    await done;
    expect(log.indexOf('saved3')).toBeLessThan(log.indexOf('deleteState'));
  });

  it('a delete AWS may still carry out keeps its record suspect', async () => {
    const { done, saved } = run(stackState({ A: rec(), B: rec() }), async (id) => {
      if (id === 'A') throw markNotGone(new Error('stopped at its deadline'));
      return undefined;
    });
    await done;
    expect(markerOf(saved.at(-1))?.inFlight).toEqual(['A']);
  });

  it('writes no marker when nothing will be deleted', async () => {
    const { done, saved } = run(stackState({ A: rec({ deletionPolicy: 'Retain' }) }), async () => undefined);
    await done;
    expect(saved.some((s) => Object.hasOwn(s, 'destroyUnsettled'))).toBe(false);
  });

  it('keeps an earlier interrupted destroy\'s suspect this run never sent a delete', async () => {
    // A depends on B: A's failure keeps B unsent. A's own delete settled, and R is never deleted.
    const state = stackState(
      { A: rec({ dependencies: ['B'] }), B: rec(), C: rec(), R: rec({ physicalId: 'phys-r', deletionPolicy: 'Retain' }) },
      { destroyUnsettled: { since: 1, inFlight: ['A', 'B', 'R'] } }
    );
    const { done, saved } = run(state, async (id) => {
      if (id === 'A') throw new Error('AccessDenied');
      return undefined;
    });
    await done;
    const last = saved.at(-1)!;
    expect(Object.keys(last.resources).sort()).toEqual(['A', 'B', 'R']);
    expect(markerOf(last)?.inFlight).toEqual(['B']);
  });

  it('a single Ctrl-C drains the delete in flight and clears the marker', async () => {
    let finish!: () => void;
    const { done, saved } = run(stackState({ A: rec(), B: rec({ dependencies: ['A'] }) }), (id) =>
      id === 'B'
        ? new Promise<undefined>((resolve) => (finish = () => resolve(undefined)))
        : Promise.resolve(undefined)
    );
    await vi.waitFor(() => expect(finish).toBeDefined());
    signal();
    finish();
    await done;
    expect(exitSpy).not.toHaveBeenCalled();
    const last = saved.at(-1)!;
    expect(Object.keys(last.resources)).toEqual(['A']);
    expect(Object.hasOwn(last, 'destroyUnsettled')).toBe(false);
  });

  it('a force-quit saves the remaining records naming the delete in flight, then exits 130', async () => {
    let started = false;
    const { saved } = run(stackState({ A: rec(), B: rec({ dependencies: ['A'] }) }), (id) => {
      if (id !== 'B') return Promise.resolve(undefined);
      started = true;
      return new Promise(() => undefined);
    });
    await vi.waitFor(() => expect(started).toBe(true));
    const savesBefore = saved.length;
    const signalledAt = Date.now();
    signal();
    signal();
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(130));
    const flushed = saved.slice(savesBefore);
    expect(flushed).toHaveLength(1);
    expect(Object.keys(flushed[0]!.resources).sort()).toEqual(['A', 'B']);
    expect(markerOf(flushed[0])?.inFlight).toEqual(['B']);
    // The deploy's settle window starts when the flush wrote it, not when the destroy began.
    expect(markerOf(flushed[0])!.since).toBeGreaterThanOrEqual(signalledAt);
  });

  it('the marker save and a force-quit before any delete keep the outputs and the exports index', async () => {
    let started = false;
    const { saved, removeStack } = run(
      stackState({ A: rec() }, { outputs: { E: 'v' }, exportNames: ['E'] }),
      () => {
        started = true;
        return new Promise(() => undefined);
      }
    );
    await vi.waitFor(() => expect(started).toBe(true));
    expect(saved[0]!.outputs).toEqual({ E: 'v' });
    signal();
    signal();
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(130));
    const flushed = saved.at(-1)!;
    expect(markerOf(flushed)?.inFlight).toEqual(['A']);
    expect([flushed.outputs, flushed.exportNames]).toEqual([{ E: 'v' }, ['E']]);
    expect(removeStack).not.toHaveBeenCalled();
  });

  it('a force-quit after a delete empties the outputs and drops the exports index entries', async () => {
    let started = false;
    // A depends on B: A is deleted first, then B hangs.
    const { saved, removeStack } = run(
      stackState({ A: rec({ dependencies: ['B'] }), B: rec() }, { outputs: { E: 'v' }, exportNames: ['E'] }),
      (id) => {
        if (id === 'A') return Promise.resolve(undefined);
        started = true;
        return new Promise(() => undefined);
      }
    );
    await vi.waitFor(() => expect(started).toBe(true));
    signal();
    signal();
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(130));
    const flushed = saved.at(-1)!;
    expect(Object.keys(flushed.resources)).toEqual(['B']);
    expect(markerOf(flushed)?.inFlight).toEqual(['B']);
    expect(flushed.outputs).toEqual({});
    expect(removeStack).toHaveBeenCalled();
  });

  it('a delete landing during a force-quit before any delete still ends with the outputs emptied', async () => {
    let finishA!: () => void;
    let releaseFlush!: () => void;
    const flushHeld = new Promise<void>((resolve) => (releaseFlush = resolve));
    // Hold the flush's loaded-record save (it names A in flight) until A's emptying save landed.
    const r = run(
      stackState({ A: rec({ dependencies: ['B'] }), B: rec() }, { outputs: { E: 'v' }, exportNames: ['E'] }),
      (id) =>
        id === 'A'
          ? new Promise<undefined>((resolve) => (finishA = () => resolve(undefined)))
          : new Promise(() => undefined),
      false,
      () => undefined,
      (body) =>
        body.destroyUnsettled?.inFlight?.includes('A') === true && Object.keys(body.outputs).length > 0
          ? flushHeld
          : undefined
    );
    await vi.waitFor(() => expect(finishA).toBeDefined());
    signal();
    signal();
    finishA();
    await vi.waitFor(() => expect(r.saved.some((s) => Object.keys(s.outputs).length === 0)).toBe(true));
    releaseFlush();
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(130));
    const last = r.saved.at(-1)!;
    expect(last.outputs).toEqual({});
    expect(Object.keys(last.resources)).toEqual(['B']);
    expect(r.removeStack).toHaveBeenCalled();
  });

});
