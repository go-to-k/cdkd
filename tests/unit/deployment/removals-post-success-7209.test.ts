/**
 * go-to-k/cdkd#7209: a deploy deletes the resources removed from its template
 * only once it succeeded, in its cleanup pass, beside the replaced resources'
 * old copies, as CloudFormation's cleanup phase does. A deploy that fails or
 * is interrupted before then leaves them alive and tracked; an interrupt
 * during the pass rolls nothing back; a nested child's removals wait in the
 * root's cleanup queue and are dropped from its record there.
 */

import * as fc from 'fast-check';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { executeDeployment } from '../../../src/deployment/deploy-engine/execute.js';
import { runOrQueueCleanups } from '../../../src/deployment/deploy-engine/nested-cleanup.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import {
  NestedCleanupQueue,
  withNestedCleanupQueue,
} from '../../../src/deployment/nested-cleanup-scope.js';
import {
  PENDING_CHILD_DELETES_KEY,
  withPendingChildDeletesSettled,
} from '../../../src/provisioning/providers/nested-stack/shared.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import {
  getCurrentStackName,
  withStackScope,
} from '../../../src/provisioning/resource-name/stack-scope.js';
import {
  type NestedStackProviderContext,
  getCurrentNestedStackContext,
  withNestedStackContext,
} from '../../../src/provisioning/nested-stack-context.js';
import { cleanupPassFlusher } from '../../../src/deployment/deploy-engine/execute/cleanup-removals.js';
import { startForceQuitFlushes } from '../../../src/deployment/force-quit-journal.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { queueNestedCleanup } from '../../../src/deployment/deploy-engine/nested-cleanup.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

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
    // A `{ Missing: true }` output value resolves to nothing.
    resolve: vi.fn().mockImplementation((value: unknown) =>
      Promise.resolve(
        typeof value === 'object' && value !== null && 'Missing' in value ? undefined : value
      )
    ),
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

const journalTap = vi.hoisted(() => ({ push: (_ops: unknown): void => {} }));
vi.mock('../../../src/deployment/deploy-engine/rollback.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/deploy-engine/rollback.js')>();
  return {
    ...actual,
    writeRollbackJournalSegment: vi.fn(
      async (...args: Parameters<typeof actual.writeRollbackJournalSegment>) => {
        journalTap.push(structuredClone(args[2]));
        return actual.writeRollbackJournalSegment(...args);
      }
    ),
  };
});

const TYPE = 'AWS::SQS::QueuePolicy';
const KEPT_TYPE = 'AWS::SNS::Topic';

const record = (physicalId: string, dependencies: string[] = [], type = TYPE): ResourceState =>
  ({
    physicalId,
    resourceType: type,
    properties: { Name: physicalId },
    attributes: {},
    dependencies,
    provisionedBy: 'sdk',
  }) as ResourceState;

describe('removed resources are deleted only once the deploy succeeded (go-to-k/cdkd#7209)', () => {
  let provider: ResourceProvider;
  let live: Set<string>;
  let order: string[];
  let journaled: CompletedOperation[][];
  /** physical id -> what its delete does first. */
  let onDelete: Map<string, () => void | Promise<void>>;
  let failDelete: Set<string>;
  let store: Map<string, { state: StackState; etag: string }>;
  let saves: Array<{ stack: string; state: StackState; expectedEtag?: string }>;
  let reads: number;
  let lists: number;
  let conflictOnce: (() => StackState) | undefined;
  let lockFails: boolean;
  let saveFails: boolean;

  beforeEach(() => {
    vi.clearAllMocks();
    printed.info.length = 0;
    printed.warn.length = 0;
    live = new Set();
    order = [];
    journaled = [];
    onDelete = new Map();
    failDelete = new Set();
    store = new Map();
    saves = [];
    reads = 0;
    lists = 0;
    conflictOnce = undefined;
    lockFails = false;
    saveFails = false;
    journalTap.push = (ops) => journaled.push(ops as CompletedOperation[]);
    provider = {
      create: vi.fn(),
      update: vi.fn(async (logicalId: string, physicalId: string) => {
        order.push(`update ${logicalId}`);
        return { physicalId, wasReplaced: false, attributes: {} };
      }),
      delete: vi.fn(async (_logicalId: string, physicalId: string) => {
        order.push(`delete ${physicalId}`);
        await onDelete.get(physicalId)?.();
        if (failDelete.has(physicalId)) throw new Error(`AccessDenied: cannot delete ${physicalId}`);
        live.delete(physicalId);
      }),
      readCurrentState: vi.fn(async (physicalId: string) =>
        live.has(physicalId) ? { Name: physicalId } : RESOURCE_NOT_FOUND
      ),
      getAttribute: vi.fn(),
      disableOuterRetry: true,
    } as unknown as ResourceProvider;
  });

  function makeEngine(
    opts: {
      nested?: true;
      strictGetAtt?: true;
      wait?: { timeoutMs: number; pollMs: number };
      consumerCleanupQueue?: NestedCleanupQueue;
    } = {}
  ): DeployEngine {
    const registry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' as const }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    };
    let etagSeq = 0;
    return new DeployEngine(
      {
        getState: vi.fn(async (stack: string) => {
          reads++;
          const held = store.get(stack);
          return held === undefined ? null : { state: structuredClone(held.state), etag: held.etag };
        }),
        listStacks: vi.fn(async () => {
          lists++;
          return [];
        }),
        saveState: vi.fn(
          async (stack: string, _region: string, state: StackState, options?: { expectedEtag?: string }) => {
            if (saveFails) throw new Error('AccessDenied: cannot write the state');
            if (conflictOnce !== undefined && options?.expectedEtag !== undefined) {
              const next = conflictOnce();
              conflictOnce = undefined;
              store.set(stack, { state: next, etag: `e${++etagSeq}` });
              throw Object.assign(new Error('PreconditionFailed'), {
                name: 'PreconditionFailed',
                $metadata: { httpStatusCode: 412 },
              });
            }
            const etag = `e${++etagSeq}`;
            store.set(stack, { state: structuredClone(state), etag });
            saves.push({ stack, state: structuredClone(state), expectedEtag: options?.expectedEtag });
            return etag;
          }
        ),
        loadRollbackJournal: vi.fn().mockResolvedValue(null),
        deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
        purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
        rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
        warmConnections: vi.fn().mockResolvedValue(undefined),
      } as unknown as never,
      {
        listRetiringExports: vi.fn(async () => undefined),
        acquireLockWithRetry: vi.fn(async () => {
          if (lockFails) throw new Error('LockError: held by another deploy');
        }),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as unknown as never,
      { getDirectDependencies: () => [] } as unknown as never,
      {} as unknown as never,
      registry as unknown as never,
      {
        concurrency: 4,
        noRollback: true,
        ...(opts.strictGetAtt === true && { strictGetAtt: true }),
        ...(opts.wait !== undefined && { unsettledRevertWait: opts.wait }),
        ...(opts.consumerCleanupQueue !== undefined && {
          consumerCleanupQueue: opts.consumerCleanupQueue,
        }),
        ...(opts.nested === true && {
          parentStackInfo: { parentStack: 'Root', parentLogicalId: 'Child', parentRegion: 'us-east-1' },
        }),
      } as never,
      'us-east-1'
    );
  }

  /**
   * `Kept` is updated in place; each of `removed` is removed from the template.
   * Records carry `deps`.
   */
  async function deploy(
    engine: DeployEngine,
    opts: {
      stackName?: string;
      removed?: string[];
      deps?: Record<string, string[]>;
      outputs?: Record<string, unknown>;
      instanceId?: true;
      /** go-to-k/cdkd#7243: old copies an earlier deploy recorded, by physical id. */
      superseded?: string[];
      oldCopy?: (physicalId: string) => Partial<ResourceState>;
      keptId?: string;
    } = {}
  ): Promise<{ state: StackState; actualCounts: Record<string, number>; host: StackState }> {
    const stackName = opts.stackName ?? 'MyStack';
    const removed = opts.removed ?? [];
    const resources: Record<string, ResourceState> = { Kept: record(opts.keptId ?? 'kept-1', [], KEPT_TYPE) };
    for (const id of removed) {
      resources[id] = record(`${id}-1`, opts.deps?.[id] ?? []);
      live.add(`${id}-1`);
    }
    const template = {
      Resources: { Kept: { Type: KEPT_TYPE, Properties: { Name: 'kept-2' } } },
      ...(opts.outputs !== undefined && { Outputs: opts.outputs }),
    } as unknown as CloudFormationTemplate;
    const currentState = {
      version: 13,
      stackName,
      region: 'us-east-1',
      resources,
      outputs: {},
      ...(opts.instanceId === true && { stackInstanceId: 'inst-1' }),
      ...(opts.superseded !== undefined && {
        supersededResources: opts.superseded.map((id) => ({
          logicalId: 'Replaced',
          supersededAt: 1,
          state: { ...record(id), ...opts.oldCopy?.(id) },
        })),
      }),
      lastModified: 0,
    } as unknown as StackState;
    for (const id of opts.superseded ?? []) live.add(id);
    store.set(stackName, { state: structuredClone(currentState), etag: 'etag-0' });
    const changes = new Map<string, ResourceChange>([
      [
        'Kept',
        {
          logicalId: 'Kept',
          changeType: 'UPDATE',
          resourceType: KEPT_TYPE,
          currentProperties: { Name: 'kept-1' },
          desiredProperties: { Name: 'kept-2' },
          propertyChanges: [{ path: 'Name', oldValue: 'kept-1', newValue: 'kept-2', requiresReplacement: false }],
        } as unknown as ResourceChange,
      ],
      ...removed.map(
        (id) =>
          [id, { logicalId: id, changeType: 'DELETE', resourceType: TYPE, currentProperties: {} }] as [
            string,
            ResourceChange,
          ]
      ),
    ]);
    const result = (await executeDeployment(
      engine,
      template,
      currentState,
      changes,
      {} as never,
      [['Kept']],
      stackName,
      template,
      undefined,
      undefined,
      'etag-0'
    )) as unknown as { state: StackState; actualCounts: Record<string, number> };
    return { ...result, host: currentState };
  }

  const at = (entry: string): number => {
    const index = order.indexOf(entry);
    expect(index, `${entry} in ${order.join(', ')}`).toBeGreaterThanOrEqual(0);
    return index;
  };
  const deletes = (): string[] => order.filter((entry) => entry.startsWith('delete'));

  it('deletes a removal after the updates, counted, journal-free and saved as the inline delete was', async () => {
    const result = await deploy(makeEngine(), { removed: ['Gone'], instanceId: true });

    expect(at('update Kept')).toBeLessThan(at('delete Gone-1'));
    expect(result.actualCounts['deleted']).toBe(1);
    expect(result.actualCounts['deleteSkipped']).toBe(0);
    expect(result.state.resources['Gone']).toBeUndefined();
    // The per-resource save after the delete, and its retired name generation.
    const last = saves.at(-1)!.state;
    expect(last.resources['Gone']).toBeUndefined();
    expect(last.retiredNameGenerations).toEqual({ Gone: 0 });
    expect(journaled).toEqual([]);
    expect(printed.warn).toEqual([]);
  });

  it('a deploy whose outputs fail deletes no removal: it stays alive, recorded and unjournaled', async () => {
    await expect(
      deploy(makeEngine({ strictGetAtt: true }), {
        removed: ['Gone'],
        outputs: { Out: { Value: { Missing: true } } },
      })
    ).rejects.toThrow();

    expect(deletes()).toEqual([]);
    expect(live.has('Gone-1')).toBe(true);
    expect(store.get('MyStack')!.state.resources['Gone']?.physicalId).toBe('Gone-1');
    // The journal `cdkd rollback` replays holds no operation for it, so a
    // rollback neither re-creates nor deletes it.
    expect(journaled.flat().map((op) => op.logicalId)).toEqual(['Kept']);
  });

  it('an interrupt after the updates keeps every removal, with no rollback and no journal (exit 2)', async () => {
    const engine = makeEngine();
    vi.mocked(provider.update).mockImplementationOnce(async (logicalId: string, physicalId: string) => {
      order.push(`update ${logicalId}`);
      engine.interrupted = true;
      engine.interruptCause = 'user';
      return { physicalId, wasReplaced: false, attributes: {} };
    });

    const result = await deploy(engine, { removed: ['A', 'B'] });

    expect(deletes()).toEqual([]);
    expect(result.actualCounts['deleteSkipped']).toBe(2);
    expect(result.state.resources['A']?.physicalId).toBe('A-1');
    expect(result.state.resources['B']?.physicalId).toBe('B-1');
    expect(journaled).toEqual([]);
    expect(printed.warn.join('\n')).toContain(
      `A (${TYPE}) was removed from the template, but the deploy was interrupted before its cleanup deleted it`
    );
  });

  it('an interrupt during the cleanup pass sends nothing more and keeps what is left (exit 2)', async () => {
    const engine = makeEngine();
    // `First` depends on `Second`: `First` goes first, and the Ctrl-C lands then.
    onDelete.set('First-1', () => {
      engine.interrupted = true;
      engine.interruptCause = 'user';
    });

    const result = await deploy(engine, { removed: ['First', 'Second'], deps: { First: ['Second'] } });

    expect(deletes()).toEqual(['delete First-1']);
    expect(result.actualCounts['deleted']).toBe(1);
    expect(result.actualCounts['deleteSkipped']).toBe(1);
    expect(result.state.resources['First']).toBeUndefined();
    expect(result.state.resources['Second']?.physicalId).toBe('Second-1');
    expect(journaled).toEqual([]);
    expect(printed.warn.join('\n')).toContain(
      `Second (${TYPE}) was removed from the template, but the deploy was interrupted before its cleanup deleted it`
    );
  });

  it('a save during the cleanup records the outputs the deploy resolved', async () => {
    await deploy(makeEngine(), { removed: ['Gone'], outputs: { Out: { Value: 'v-new' } } });

    // The per-resource save after the removal's delete.
    const last = saves.at(-1)!.state;
    expect(last.resources['Gone']).toBeUndefined();
    expect(last.outputs).toEqual({ Out: 'v-new' });
  });

  /** The removal `Gone`'s deadline fires at once; its delete runs on (`gate`). */
  function deadlineFiresOnGone(after?: 'finished'): { release: () => void } {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    onDelete.set('Gone-1', () => gate);
    vi.mocked(withResourceDeadline).mockImplementation(async (operation, opts) => {
      const fired = opts.onTimeout(1_000) as Error & { logicalId?: string };
      if (fired.logicalId !== 'Gone') return operation();
      if (after === 'finished') {
        // Fired just as the delete finished: its body is already settled.
        await operation();
        await new Promise((resolve) => setTimeout(resolve, 0));
        throw fired;
      }
      void operation().catch(() => undefined);
      throw fired;
    });
    return { release };
  }

  it('waits for a removal whose deadline fired, and counts it deleted once it finished', async () => {
    const { release } = deadlineFiresOnGone();
    let settled = false;
    const deploying = deploy(makeEngine(), { removed: ['Gone'] }).then((result) => {
      settled = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Still running: the pass does not end, nor the lock go, under the delete.
    expect(settled).toBe(false);
    release();
    const result = await deploying;

    expect(result.actualCounts['deleted']).toBe(1);
    expect(result.actualCounts['deleteSkipped']).toBe(0);
    expect(result.state.resources['Gone']).toBeUndefined();
  });

  it('keeps a removal whose deadline fired and whose delete then failed (exit 2)', async () => {
    const { release } = deadlineFiresOnGone();
    failDelete.add('Gone-1');
    const deploying = deploy(makeEngine(), { removed: ['Gone'] });
    release();
    const result = await deploying;

    expect(result.actualCounts['deleteSkipped']).toBe(1);
    expect(result.state.resources['Gone']?.physicalId).toBe('Gone-1');
    expect(printed.warn.join('\n')).toContain('its delete did not finish within --resource-timeout');
  });

  it('gives up on a removal whose deadline fired and whose delete never ends: kept, and the deploy returns', async () => {
    deadlineFiresOnGone();

    const result = await deploy(makeEngine({ wait: { timeoutMs: 50, pollMs: 10 } }), { removed: ['Gone'] });

    expect(result.actualCounts['deleteSkipped']).toBe(1);
    expect(result.state.resources['Gone']?.physicalId).toBe('Gone-1');
  });

  it('an interrupt ends the wait for a removal whose deadline fired: kept', async () => {
    deadlineFiresOnGone();
    const engine = makeEngine({ wait: { timeoutMs: 60_000, pollMs: 10 } });
    setTimeout(() => {
      engine.interrupted = true;
      engine.interruptCause = 'user';
    }, 30);

    const result = await deploy(engine, { removed: ['Gone'] });

    expect(result.actualCounts['deleteSkipped']).toBe(1);
    expect(result.state.resources['Gone']?.physicalId).toBe('Gone-1');
  });

  it('a removal whose delete settled before its deadline was read counts as deleted', async () => {
    deadlineFiresOnGone('finished').release();

    const result = await deploy(makeEngine(), { removed: ['Gone'] });

    expect(result.actualCounts['deleted']).toBe(1);
    expect(result.actualCounts['deleteSkipped']).toBe(0);
    expect(result.state.resources['Gone']).toBeUndefined();
  });

  it("a force-quit during the deploy's own cleanup stops new deletes and journals nothing", async () => {
    let release!: () => void;
    onDelete.set(
      'First-1',
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );
    const deploying = deploy(makeEngine(), { removed: ['First', 'Second'], deps: { First: ['Second'] } });
    await vi.waitFor(() => expect(release).toBeDefined());

    const started = startForceQuitFlushes();
    expect(started.pending).toBe(1);
    await started.done;
    release();
    const result = await deploying;

    expect(deletes()).toEqual(['delete First-1']);
    expect(result.actualCounts['deleted']).toBe(1);
    expect(result.actualCounts['deleteSkipped']).toBe(1);
    expect(result.state.resources['Second']?.physicalId).toBe('Second-1');
    expect(journaled).toEqual([]);
  });

  it('a deploy that removes nothing makes no extra read, list or save', async () => {
    const result = await deploy(makeEngine());

    expect(deletes()).toEqual([]);
    expect(reads).toBe(0);
    expect(lists).toBe(0);
    // The one per-resource save of the update.
    expect(saves).toHaveLength(1);
    expect(result.actualCounts['deleted']).toBe(0);
  });

  describe('an old copy waiting for a record of another type', () => {
    const uses = (deps: Record<string, string[]>) => (id: string) => ({
      resourceType: 'AWS::Test::Old',
      dependencies: deps[id] ?? [],
    });
    let failing: Set<string>;
    let skipping: Set<string>;
    beforeEach(() => {
      failing = new Set();
      skipping = new Set();
      vi.mocked(provider.delete).mockImplementation(async (logicalId: string) => {
        order.push(`delete ${logicalId}`);
        if (failing.has(logicalId)) throw new Error('AccessDenied');
        return skipping.has(logicalId) ? { outcome: 'skipped', reason: 'the handler refused' } : undefined;
      });
    });
    const listed = (result: { host: StackState }) =>
      (result.host.supersededResources ?? []).map((row) => row.state.physicalId);

    it.each([[['H']], [['H', 'Pol']]])('goes after that record is removed and before what it depends on: %j', async (deps) => {
      const result = await deploy(makeEngine(), {
        removed: ['H', 'Pol'],
        superseded: ['Pol-1'],
        oldCopy: uses({ 'Pol-1': deps }),
      });
      expect(deletes()).toEqual(['delete Pol', 'delete Replaced', 'delete H']);
      expect(result.actualCounts['deleteSkipped']).toBe(0);
      expect(listed(result)).toEqual([]);
    });

    it.each(['failed', 'was skipped'])('keeps what it depends on when the delete of that record %s', async (how) => {
      (how === 'failed' ? failing : skipping).add('Pol');
      const result = await deploy(makeEngine(), {
        removed: ['H', 'Pol', 'Other'],
        superseded: ['Pol-1'],
        oldCopy: uses({ 'Pol-1': ['H'] }),
      });
      expect(deletes().sort()).toEqual(['delete Other', 'delete Pol']);
      expect(Object.keys(result.state.resources).sort()).toEqual(['H', 'Kept', 'Pol']);
      expect(result.actualCounts['deleteSkipped']).toBe(2);
      expect(listed(result)).toEqual(['Pol-1']);
    });

    it.each([
      ['AWS::Test::Old', ['Kept'], 0],
      ['Custom::Old', ['H', 'Kept'], 1],
    ])('a %s copy whose own delete failed leaves %j', async (resourceType, left, skipped) => {
      failing.add('Replaced');
      const result = await deploy(makeEngine(), {
        removed: ['H', 'Pol'],
        superseded: ['Pol-1'],
        oldCopy: () => ({ resourceType, dependencies: ['H'] }),
      });
      expect(deletes().slice(0, 2)).toEqual(['delete Pol', 'delete Replaced']);
      expect(Object.keys(result.state.resources).sort()).toEqual(left);
      expect(result.actualCounts['deleteSkipped']).toBe(skipped);
      expect(listed(result)).toEqual(['Pol-1']);
    });

    it('a custom resource copy whose own delete failed keeps its handler though another copy waits for that', async () => {
      const refused = provider.delete;
      provider.delete = vi.fn(async (...args: Parameters<ResourceProvider['delete']>) => {
        if (args[1] === 'a-1') failing.add('Replaced');
        return refused(...args);
      });
      const result = await deploy(makeEngine(), {
        removed: ['H'],
        superseded: ['a-1', 'H-1'],
        oldCopy: (id) => ({ resourceType: 'Custom::Old', dependencies: id === 'a-1' ? ['H'] : [] }),
      });
      expect(deletes()).toEqual(['delete Replaced']);
      expect(Object.keys(result.state.resources).sort()).toEqual(['H', 'Kept']);
      expect(result.actualCounts['deleteSkipped']).toBe(1);
      expect(listed(result).sort()).toEqual(['H-1', 'a-1']);
    });

    it('keeps what it uses though another copy waits for that', async () => {
      failing.add('P');
      const result = await deploy(makeEngine(), {
        removed: ['H', 'P'],
        superseded: ['P-1', 'H-1'],
        oldCopy: uses({ 'P-1': ['H'] }),
      });
      expect(deletes()).toEqual(['delete P']);
      expect(Object.keys(result.state.resources).sort()).toEqual(['H', 'Kept', 'P']);
      expect(result.actualCounts['deleteSkipped']).toBe(2);
      expect(listed(result).sort()).toEqual(['H-1', 'P-1']);
    });

    it('keeps what it uses though a copy that holds nothing waits for that', async () => {
      failing.add('P');
      const result = await deploy(makeEngine(), {
        removed: ['D', 'H', 'P'],
        deps: { D: ['P'] },
        superseded: ['P-1', 'H-1'],
        oldCopy: uses({ 'P-1': ['H'], 'H-1': ['D'] }),
        keptId: 'H-1',
      });
      expect(deletes()).toEqual(['delete D', 'delete P']);
      expect(Object.keys(result.state.resources).sort()).toEqual(['H', 'Kept', 'P']);
      expect(listed(result).sort()).toEqual(['H-1', 'P-1']);
    });

    it('goes last when nothing it uses is recorded', async () => {
      const result = await deploy(makeEngine(), {
        removed: ['Other', 'Pol', 'Third'],
        deps: { Third: ['Other'] },
        superseded: ['Pol-1'],
        oldCopy: uses({}),
      });
      expect(deletes().at(-1)).toBe('delete Replaced');
      expect(listed(result)).toEqual([]);
    });

    it('holds no removal for a record the template keeps', async () => {
      const result = await deploy(makeEngine(), {
        removed: ['H'],
        superseded: ['kept-1'],
        oldCopy: uses({ 'kept-1': ['H'] }),
      });
      expect(deletes()).toEqual(['delete H']);
      expect(result.actualCounts['deleteSkipped']).toBe(0);
      expect(listed(result)).toEqual(['kept-1']);
    });

    it.each([
      ['what it depends on needs that record', ['H', 'Pol'], { H: ['Pol'] }, { 'Pol-1': ['H'] }, ['Pol-1']],
      [
        'two copies wait across each other',
        ['H1', 'H2', 'P1', 'P2'],
        { H1: ['P2'], H2: ['P1'] },
        { 'P1-1': ['H1'], 'P2-1': ['H2'] },
        ['P2-1'],
      ],
    ])('never keeps a removal where %s', async (_what, removed, deps, copies, left) => {
      const result = await deploy(makeEngine(), {
        removed,
        deps: deps as unknown as Record<string, string[]>,
        superseded: Object.keys(copies),
        oldCopy: uses(copies as unknown as Record<string, string[]>),
      });
      expect(deletes()).toEqual(expect.arrayContaining(removed.map((id) => `delete ${id}`)));
      expect(result.actualCounts['deleteSkipped']).toBe(0);
      expect(listed(result)).toEqual(left);
    });

    it('keeps what that record does not need gone first when it goes after the turn of the copy', async () => {
      const result = await deploy(makeEngine(), {
        removed: ['D', 'H', 'Pol'],
        deps: { D: ['Pol'] },
        superseded: ['Pol-1'],
        oldCopy: uses({ 'Pol-1': ['D', 'H'] }),
      });
      expect(deletes()).toEqual(['delete D', 'delete Pol']);
      expect(Object.keys(result.state.resources).sort()).toEqual(['H', 'Kept']);
      expect(result.actualCounts['deleteSkipped']).toBe(1);
      expect(listed(result)).toEqual(['Pol-1']);
    });

    it('every mix of removals and copies ends empty, and a copy loses only what its wait needs gone', async () => {
      const ids = ['R0', 'R1', 'R2', 'R3'];
      const subset = fc.subarray(ids);
      const scenario = fc.record({
        links: fc.tuple(...ids.map(() => subset)),
        copies: fc.array(fc.record({ uses: subset, waits: fc.boolean(), custom: fc.boolean() }), {
          minLength: 1,
          maxLength: 3,
        }),
        failing: fc.subarray([...ids.map((id) => `${id}:${id}-1`), 'old0', 'old1', 'old2']),
      });
      await fc.assert(
        fc.asyncProperty(scenario, async ({ links, copies, failing: failOnce }) => {
          // A record depends on later ones only: a template has no cycle.
          const deps = Object.fromEntries(
            ids.map((id, i) => [id, links[i]!.filter((dep) => ids.indexOf(dep) > i)])
          );
          const idOf = (i: number): string => (copies[i]!.waits ? `${ids[i]!}-1` : `old${i}`);
          const byId = new Map(copies.map((copy, i) => [idOf(i), { ...copy, i }]));
          let fail = new Set(failOnce);
          const lost = new Set<string>();
          const tried = new Set<string>();
          provider.delete = vi.fn(async (logicalId: string, physicalId: string) => {
            const key =
              logicalId === 'Replaced' ? `old${byId.get(physicalId)!.i}` : `${logicalId}:${physicalId}`;
            if (logicalId === 'Replaced') tried.add(physicalId);
            if (fail.has(key)) throw new Error('AccessDenied');
            if (logicalId !== 'Replaced') lost.add(logicalId);
          }) as unknown as ResourceProvider['delete'];
          let removed = ids;
          let left = [...byId.keys()];
          for (let round = 0; round <= ids.length + copies.length; round++) {
            const before = removed;
            tried.clear();
            const result = await deploy(makeEngine(), {
              removed,
              deps,
              superseded: left,
              oldCopy: (id) => ({
                dependencies: byId.get(id)!.uses,
                resourceType: byId.get(id)!.custom ? 'Custom::Old' : 'AWS::Test::Old',
              }),
            });
            const had = left;
            left = listed(result);
            removed = ids.filter((id) => Object.hasOwn(result.state.resources, id));
            for (const id of left) {
              const copy = byId.get(id)!;
              if (tried.has(id) && !copy.custom) continue;
              const awaited = copy.waits && before.includes(ids[copy.i]!) ? [ids[copy.i]!] : [];
              // What must go before the awaited record, through its users: records and copies.
              const needed = new Set<string>();
              const queue = [...awaited];
              for (let r = queue.pop(); r !== undefined; r = queue.pop()) {
                if (needed.has(r)) continue;
                needed.add(r);
                queue.push(...before.filter((user) => deps[user]!.includes(r)));
                for (const other of had.map((o) => byId.get(o)!)) {
                  if (other.uses.includes(r) && other.waits && before.includes(ids[other.i]!)) {
                    queue.push(ids[other.i]!);
                  }
                }
              }
              const gone = copy.uses.filter((r) => before.includes(r) && lost.has(r));
              expect(gone.filter((r) => !needed.has(r))).toEqual([]);
            }
            fail = new Set();
          }
          expect({ removed, left }).toEqual({ removed: [], left: [] });
        }),
        { numRuns: 100 }
      );
    }, 30_000);

    it("stays pending on a nested child's row when that record went after its turn", async () => {
      const queue = new NestedCleanupQueue();
      const result = await withNestedCleanupQueue(queue, () =>
        deploy(makeEngine({ nested: true }), {
          stackName: 'Root~Child',
          removed: ['H', 'Pol'],
          deps: { H: ['Pol'] },
          superseded: ['Pol-1'],
          oldCopy: uses({ 'Pol-1': ['H'] }),
          instanceId: true,
        })
      );
      store.set('Root~Child', {
        state: structuredClone({ ...result.state, supersededResources: result.host.supersededResources }),
        etag: 'child-final',
      });
      const settled: number[] = [];
      await queue.runAll(
        { interrupted: () => false, removalsSettled: (_stack, n) => settled.push(n) },
        { info: vi.fn(), warn: vi.fn() },
        4
      );
      expect(deletes()).toEqual(['delete H', 'delete Pol']);
      expect(store.get('Root~Child')!.state.supersededResources).toHaveLength(1);
      expect(result.actualCounts['queuedRemovals']).toBe(2);
      expect(settled).toEqual([1]);
    });
  });

  describe("a nested child's removals wait in the root's cleanup queue", () => {
    async function deployChild(queue: NestedCleanupQueue, removed: string[]) {
      const engine = makeEngine({ nested: true });
      const result = await withNestedCleanupQueue(queue, () =>
        deploy(engine, { stackName: 'Root~Child', removed, instanceId: true })
      );
      // As deploy-flow's final save leaves the child's record.
      store.set('Root~Child', { state: structuredClone(result.state), etag: 'child-final' });
      saves.length = 0;
      return result;
    }

    it('deletes nothing during the child deploy, then deletes and drops it from the root queue', async () => {
      const queue = new NestedCleanupQueue();
      const result = await deployChild(queue, ['Gone']);

      expect(deletes()).toEqual([]);
      expect(result.state.resources['Gone']?.physicalId).toBe('Gone-1');
      expect(result.actualCounts['deleted']).toBe(0);
      // The parent's row records it as pending, for a retry if the root keeps it.
      expect(result.actualCounts['queuedRemovals']).toBe(1);
      expect(queue.size).toBe(1);

      const settled: Array<[string, number]> = [];
      const outcome = await queue.runAll(
        { interrupted: () => false, removalsSettled: (stack, n) => settled.push([stack, n]) },
        { info: vi.fn(), warn: vi.fn() },
        4
      );

      expect(deletes()).toEqual(['delete Gone-1']);
      // go-to-k/cdkd#9207: the marker before the delete, then the drop clearing it.
      expect(saves).toHaveLength(2);
      expect(saves[0]!.expectedEtag).toBe('child-final');
      expect(saves[0]!.state.destroyUnsettled?.inFlight).toEqual(['Gone']);
      // Conditional on the marker save's own ETag.
      expect(saves[1]!.expectedEtag).toMatch(/^e\d+$/);
      expect(saves[1]!.state.resources['Gone']).toBeUndefined();
      expect(saves[1]!.state.resources['Kept']).toBeDefined();
      expect(saves[1]!.state.retiredNameGenerations).toEqual({ Gone: 0 });
      expect(Object.hasOwn(saves[1]!.state, 'destroyUnsettled')).toBe(false);
      // A child's deletes are not its root's rows, as they never were.
      expect(outcome.deleted).toBe(0);
      expect(outcome.deleteSkipped).toBe(0);
      expect(settled).toEqual([['Root~Child', 1]]);
    });

    it('keeps the record of a removal whose delete failed, counted toward exit 2 and still pending', async () => {
      const queue = new NestedCleanupQueue();
      await deployChild(queue, ['Gone']);
      failDelete.add('Gone-1');

      const settled: Array<[string, number]> = [];
      const outcome = await queue.runAll(
        { interrupted: () => false, removalsSettled: (stack, n) => settled.push([stack, n]) },
        { info: vi.fn(), warn: vi.fn() },
        4
      );

      expect(deletes()).toEqual(['delete Gone-1']);
      // go-to-k/cdkd#9207: the marker, then the save clearing it.
      expect(saves.map((save) => save.state.destroyUnsettled?.inFlight)).toEqual([['Gone'], undefined]);
      expect(store.get('Root~Child')!.state.resources['Gone']?.physicalId).toBe('Gone-1');
      expect(outcome.deleteSkipped).toBe(1);
      expect(settled).toEqual([['Root~Child', 0]]);
    });

    it('never deletes nor drops a removal the fresh read records differently', async () => {
      const queue = new NestedCleanupQueue();
      await deployChild(queue, ['Gone']);
      // A rollback or another deploy wrote a new record of the id since.
      const fresh = store.get('Root~Child')!;
      fresh.state.resources['Gone'] = record('Gone-2');

      const outcome = await queue.runAll(
        { interrupted: () => false },
        { info: vi.fn(), warn: vi.fn() },
        4
      );

      expect(deletes()).toEqual([]);
      expect(saves).toEqual([]);
      expect(store.get('Root~Child')!.state.resources['Gone']?.physicalId).toBe('Gone-2');
      expect(outcome.deleteSkipped).toBe(0);
    });

    it('re-checks the record on a write conflict and drops it only while it is still the deleted one', async () => {
      const queue = new NestedCleanupQueue();
      await deployChild(queue, ['Gone', 'AlsoGone']);
      // Armed after the go-to-k/cdkd#9207 marker's save.
      onDelete.set('AlsoGone-1', () => {
        conflictOnce = () => {
          const next = structuredClone(store.get('Root~Child')!.state);
          next.resources['Gone'] = record('Gone-2');
          return next;
        };
      });

      await queue.runAll({ interrupted: () => false }, { info: vi.fn(), warn: vi.fn() }, 4);

      expect(deletes().sort()).toEqual(['delete AlsoGone-1', 'delete Gone-1']);
      expect(saves).toHaveLength(2);
      expect(saves[1]!.state.resources['Gone']?.physicalId).toBe('Gone-2');
      expect(saves[1]!.state.resources['AlsoGone']).toBeUndefined();
      expect(saves[1]!.state.retiredNameGenerations).toEqual({ AlsoGone: 0 });
    });

    it("deletes in the child's own name scope and nested-stack context, not the root's", async () => {
      const queue = new NestedCleanupQueue();
      const childCtx = {
        parentStackName: 'Root~Child',
        parentRegion: 'us-east-1',
        stateBackend: { getState: async () => null },
      } as unknown as NestedStackProviderContext;
      const engine = makeEngine({ nested: true });
      const result = await withStackScope(
        { stackName: 'Root~Child', stackInstanceId: undefined, nameGenerations: undefined },
        () =>
          withNestedStackContext(childCtx, () =>
            withNestedCleanupQueue(queue, () => deploy(engine, { stackName: 'Root~Child', removed: ['Gone'] }))
          )
      );
      store.set('Root~Child', { state: structuredClone(result.state), etag: 'child-final' });
      const seen: Array<[string | undefined, unknown]> = [];
      onDelete.set('Gone-1', () => {
        seen.push([getCurrentStackName(), getCurrentNestedStackContext()?.parentStackName]);
      });

      // The root's own scope, as `runAll` runs in it.
      await withStackScope(
        { stackName: 'Root', stackInstanceId: undefined, nameGenerations: undefined },
        () => queue.runAll({ interrupted: () => false }, { info: vi.fn(), warn: vi.fn() }, 4)
      );

      expect(seen).toEqual([['Root~Child', 'Root~Child']]);
    });

    it('a child finishing after its root failed deletes nothing, never running its pass itself', async () => {
      const queue = new NestedCleanupQueue();
      queue.abandon('failed');

      const result = await deployChild(queue, ['Gone']);

      expect(deletes()).toEqual([]);
      expect(result.state.resources['Gone']?.physicalId).toBe('Gone-1');
      expect(queue.size).toBe(0);
      expect(printed.warn.join('\n')).toContain(
        'was removed from the template, but the deploy failed before its cleanup deleted it'
      );
    });

    it('a queued pass that cannot take its lock keeps every removal, counted (exit 2)', async () => {
      const queue = new NestedCleanupQueue();
      await deployChild(queue, ['Gone', 'AlsoGone']);
      lockFails = true;

      const outcome = await queue.runAll({ interrupted: () => false }, { info: vi.fn(), warn: vi.fn() }, 4);

      expect(deletes()).toEqual([]);
      expect(outcome.deleteSkipped).toBe(2);
      expect(printed.warn.join('\n')).toContain("but its nested stack's cleanup could not run");
    });

    // go-to-k/cdkd#7243: an old copy the child's state still owes a delete is
    // pending on the parent's row as a removal is, so a delete the root's
    // cleanup could not make is retried by the next deploy, which runs the
    // child again; once deleted it settles off the row.
    describe("a nested child's old copies are pending on its row until deleted", () => {
      async function deployChildWithOldCopy(queue: NestedCleanupQueue) {
        const engine = makeEngine({ nested: true });
        const result = await withNestedCleanupQueue(queue, () =>
          deploy(engine, { stackName: 'Root~Child', superseded: ['old-1'], instanceId: true })
        );
        // As deploy-flow's final save leaves the child's record.
        store.set('Root~Child', {
          state: structuredClone({
            ...result.state,
            supersededResources: result.host.supersededResources,
          }),
          etag: 'child-final',
        });
        saves.length = 0;
        return result;
      }
      const runQueue = async (queue: NestedCleanupQueue) => {
        const settled: Array<[string, number]> = [];
        const outcome = await queue.runAll(
          { interrupted: () => false, removalsSettled: (stack, n) => settled.push([stack, n]) },
          { info: vi.fn(), warn: vi.fn() },
          4
        );
        return { settled, outcome };
      };

      it('counts it pending, then settles it once the queued pass deleted it', async () => {
        const queue = new NestedCleanupQueue();
        const result = await deployChildWithOldCopy(queue);

        expect(deletes()).toEqual([]);
        expect(result.actualCounts['queuedRemovals']).toBe(1);

        const { settled } = await runQueue(queue);

        expect(deletes()).toEqual(['delete old-1']);
        expect(saves).toHaveLength(1);
        expect(saves[0]!.state.supersededResources).toBeUndefined();
        expect(settled).toEqual([['Root~Child', 1]]);
      });

      it('settles nothing for a copy still waiting for a record of another type', async () => {
        const queue = new NestedCleanupQueue();
        const { state } = await deployChildWithOldCopy(queue);
        const policy = record('old-1', [], 'AWS::Test::Policy');
        state.resources['Policy'] = policy;
        store.get('Root~Child')!.state.resources['Policy'] = policy;

        const { settled } = await runQueue(queue);

        expect(deletes()).toEqual([]);
        expect(store.get('Root~Child')!.state.supersededResources).toHaveLength(1);
        expect(settled).toEqual([['Root~Child', 0]]);
      });

      it('keeps it pending when the queued pass could not delete it', async () => {
        const queue = new NestedCleanupQueue();
        await deployChildWithOldCopy(queue);
        failDelete.add('old-1');

        const { settled, outcome } = await runQueue(queue);

        expect(deletes()).toEqual(['delete old-1']);
        expect(store.get('Root~Child')!.state.supersededResources?.map((e) => e.state.physicalId)).toEqual([
          'old-1',
        ]);
        expect(outcome.deleteSkipped ?? 0).toBe(0);
        expect(settled).toEqual([['Root~Child', 0]]);
      });

      it('keeps it pending when the drop of a deleted copy could not be written', async () => {
        const queue = new NestedCleanupQueue();
        await deployChildWithOldCopy(queue);
        saveFails = true;

        const { settled } = await runQueue(queue);

        expect(deletes()).toEqual(['delete old-1']);
        expect(store.get('Root~Child')!.state.supersededResources).toHaveLength(1);
        expect(settled).toEqual([['Root~Child', 0]]);
      });

      it('settles one the fresh read no longer lists, without deleting it', async () => {
        const queue = new NestedCleanupQueue();
        await deployChildWithOldCopy(queue);
        // Another deploy of the child deleted and dropped it since.
        const fresh = store.get('Root~Child')!;
        delete fresh.state.supersededResources;

        const { settled } = await runQueue(queue);

        expect(deletes()).toEqual([]);
        expect(settled).toEqual([['Root~Child', 1]]);
      });

      it('counts none for an old copy a record holds again', async () => {
        const queue = new NestedCleanupQueue();
        const engine = makeEngine({ nested: true });
        // `Kept` names the old copy's physical id under the same type.
        live.add('kept-1');
        const result = await withNestedCleanupQueue(queue, () =>
          deploy(engine, { stackName: 'Root~Child', superseded: ['kept-1'], instanceId: true })
        );

        expect(result.actualCounts['queuedRemovals'] ?? 0).toBe(0);
      });

      it('a top-level stack counts none: it retries its own old copies', async () => {
        failDelete.add('old-1');
        const result = await deploy(makeEngine(), { superseded: ['old-1'] });

        expect(deletes()).toEqual(['delete old-1']);
        expect(result.actualCounts['queuedRemovals'] ?? 0).toBe(0);
      });

      it('counts the one its own pass kept when no root queue takes the pass', async () => {
        failDelete.add('old-1');
        const result = await deploy(makeEngine({ nested: true }), {
          stackName: 'Root~Child',
          superseded: ['old-1'],
        });

        expect(deletes()).toEqual(['delete old-1']);
        expect(result.actualCounts['queuedRemovals']).toBe(1);
      });
    });

    it("a queued intermediate stack takes its descendants' settled removals off its own row", async () => {
      const queue = new NestedCleanupQueue();
      const mid = makeEngine({ nested: true });
      store.set('Root~Mid', {
        state: {
          version: 13,
          stackName: 'Root~Mid',
          region: 'us-east-1',
          resources: {
            Grand: {
              ...record('arn:grand', [], 'AWS::CloudFormation::Stack'),
              properties: { TemplateURL: 'u', [PENDING_CHILD_DELETES_KEY]: 1 },
            },
          },
          outputs: {},
          lastModified: 0,
        } as unknown as StackState,
        etag: 'mid-final',
      });
      // The grandchild's pass settles its one removal.
      queue.enqueue({
        stackName: 'Root~Mid~Grand',
        run: async (context) => {
          context.removalsSettled?.('Root~Mid~Grand', 1);
          return { updatePartial: 0 };
        },
        abandon: vi.fn(),
        fail: () => ({ updatePartial: 0 }),
      });
      // Mid has nothing of its own to delete, but a descendant queued one.
      const queued = withNestedCleanupQueue(queue, () =>
        queueNestedCleanup(mid, 'Root~Mid', {}, vi.fn(async () => undefined), undefined, 1)
      );
      expect(queued).toBe(true);

      await queue.runAll({ interrupted: () => false }, { info: vi.fn(), warn: vi.fn() }, 4);

      expect(saves).toHaveLength(1);
      expect(saves[0]!.stack).toBe('Root~Mid');
      expect(saves[0]!.expectedEtag).toBe('mid-final');
      expect(saves[0]!.state.resources['Grand']!.properties).toEqual({ TemplateURL: 'u' });
    });

    it('keeps the removals of a pass the root abandoned after its success, counted', async () => {
      const queue = new NestedCleanupQueue();
      await deployChild(queue, ['Gone', 'AlsoGone']);

      expect(queue.abandon('interrupted')).toBe(2);
      expect(deletes()).toEqual([]);
      expect(printed.warn.join('\n')).toContain(
        'was removed from the template, but the deploy was interrupted before its cleanup deleted it'
      );
    });
  });

  it("the root's row of a child takes back the removals its queued pass settled", async () => {
    const engine = makeEngine();
    const queue = new NestedCleanupQueue();
    queue.enqueue({
      stackName: 'MyStack~Child~Grand',
      run: async (context) => {
        context.removalsSettled?.('MyStack~Child~Grand', 2);
        return { updatePartial: 0 };
      },
      abandon: vi.fn(),
      fail: () => ({ updatePartial: 0 }),
    });
    const rootRecords: Record<string, ResourceState> = {
      Child: {
        ...record('arn:child', [], 'AWS::CloudFormation::Stack'),
        properties: { TemplateURL: 'u', [PENDING_CHILD_DELETES_KEY]: 3 },
      },
    };
    const counts = { updatePartial: 0, nestedUpdatePartial: 0, deleteSkipped: 0 };

    await runOrQueueCleanups(engine, 'MyStack', {}, queue, counts, vi.fn(), undefined, rootRecords, 0, async () => {});

    expect(rootRecords['Child']!.properties).toEqual({ TemplateURL: 'u', [PENDING_CHILD_DELETES_KEY]: 1 });
  });

  // go-to-k/cdkd#7243 (and #7209): a producer root held for its consumers
  // (#7012) runs the queue from the CLI with no `removalsSettled`, after its
  // state was saved: its own queued pass takes the child's settled count off
  // the persisted row instead.
  it("a held producer root's own pass takes its child's settled count off the saved row", async () => {
    const held = new NestedCleanupQueue();
    const engine = makeEngine({ consumerCleanupQueue: held });
    store.set('MyStack', {
      state: {
        version: 13,
        stackName: 'MyStack',
        region: 'us-east-1',
        resources: {
          Child: {
            ...record('arn:child', [], 'AWS::CloudFormation::Stack'),
            properties: { TemplateURL: 'u', [PENDING_CHILD_DELETES_KEY]: 1 },
          },
        },
        outputs: {},
        lastModified: 0,
      } as unknown as StackState,
      etag: 'root-final',
    });
    const nestedQueue = new NestedCleanupQueue();
    nestedQueue.enqueue({
      stackName: 'MyStack~Child',
      run: async (context) => {
        context.removalsSettled?.('MyStack~Child', 1);
        return { updatePartial: 0 };
      },
      abandon: vi.fn(),
      fail: () => ({ updatePartial: 0 }),
    });
    const counts = { updatePartial: 0, nestedUpdatePartial: 0, deleteSkipped: 0 };

    const queued = await runOrQueueCleanups(
      engine,
      'MyStack',
      {},
      nestedQueue,
      counts,
      vi.fn(async () => undefined),
      undefined,
      {},
      1,
      vi.fn()
    );
    expect(queued).toBe(true);

    await held.runAll({ interrupted: () => false }, { info: vi.fn(), warn: vi.fn() }, 4);

    expect(saves).toHaveLength(1);
    expect(saves[0]!.stack).toBe('MyStack');
    expect(saves[0]!.state.resources['Child']!.properties).toEqual({ TemplateURL: 'u' });
  });

  it("a force-quit during the deploy's own cleanup stops new deletes, waits for the saves, and journals nothing", async () => {
    const engine = makeEngine();
    let saved = false;
    const flush = cleanupPassFlusher(engine, async () => {
      saved = true;
    });

    expect(await flush()).toBeUndefined();
    expect(engine.interrupted).toBe(true);
    expect(saved).toBe(true);
  });

  it('withPendingChildDeletesSettled drops the key at zero and leaves a bag without one alone', () => {
    expect(withPendingChildDeletesSettled({ a: 1, [PENDING_CHILD_DELETES_KEY]: 1 }, 1)).toEqual({ a: 1 });
    expect(withPendingChildDeletesSettled({ a: 1 }, 1)).toBeUndefined();
    expect(withPendingChildDeletesSettled(undefined, 1)).toBeUndefined();
  });
});
