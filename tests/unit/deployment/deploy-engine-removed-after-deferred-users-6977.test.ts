/**
 * go-to-k/cdkd#6977: a replaced resource whose old copy still uses a resource
 * removed from the template (an old Lambda alias pointing at the removed old
 * version, after a function rename) has that old copy deleted BEFORE the
 * removed resource, as CloudFormation's cleanup phase deletes both in one
 * dependency order. Before, the removal was deleted first, AWS refused it
 * while the old copy still used it, and the deploy kept its record and
 * exited 2.
 *
 * go-to-k/cdkd#7209: both are nodes of ONE cleanup pass after the deploy
 * succeeded, ordered by each record's own dependencies, so the early pass that
 * deleted such old copies before the removals is gone.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { executeDeployment } from '../../../src/deployment/deploy-engine/execute.js';
import { supersededResourcesOf } from '../../../src/deployment/superseded-resources.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { NestedCleanupQueue } from '../../../src/deployment/nested-cleanup-scope.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type {
  ResourceChange,
  ResourceState,
  StackState,
  SupersededResourceRecord,
} from '../../../src/types/state.js';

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

// Each journal segment the engine writes, as a clone taken before the write.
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

/** Types `canRecordSuperseded` accepts, so their old copies are deferred. */
const ALIAS = 'AWS::Lambda::WebFunctionRevision';
const VERSION = 'AWS::Lambda::Version';

function awsError(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

const record = (
  physicalId: string,
  resourceType: string,
  dependencies: string[] = []
): ResourceState =>
  ({
    physicalId,
    resourceType,
    properties: { Name: physicalId },
    attributes: {},
    dependencies,
    provisionedBy: 'sdk',
  }) as ResourceState;

const replaceChange = (logicalId: string): ResourceChange =>
  ({
    logicalId,
    changeType: 'UPDATE',
    resourceType: ALIAS,
    currentProperties: { Name: `${logicalId}-old` },
    desiredProperties: { Name: `${logicalId}-new` },
    propertyChanges: [
      { path: 'Name', oldValue: `${logicalId}-old`, newValue: `${logicalId}-new`, requiresReplacement: true },
    ],
  }) as unknown as ResourceChange;

const deleteChange = (logicalId: string, resourceType: string): ResourceChange =>
  ({
    logicalId,
    changeType: 'DELETE',
    resourceType,
    currentProperties: {},
  }) as unknown as ResourceChange;

describe('an old copy using a removed resource is deleted before it (go-to-k/cdkd#6977)', () => {
  let provider: ResourceProvider;
  let live: Set<string>;
  /** physical id -> the ids whose liveness makes AWS refuse its delete. */
  let usedBy: Map<string, string[]>;
  let order: string[];
  /** physical id -> the error its delete throws. */
  let failDelete: Map<string, () => Error>;
  let journaled: CompletedOperation[][];
  /** The deployed stack's name; a nested child's is `<parent>~<logicalId>`. */
  let stackName: string;
  /** String attributes recorded on each replaced old copy, and returned by every create. */
  let oldAttributes: Record<string, string>;
  let createAttributes: Record<string, string>;
  let listStacksCalls: number;

  beforeEach(() => {
    stackName = 'MyStack';
    oldAttributes = {};
    createAttributes = {};
    listStacksCalls = 0;
    vi.clearAllMocks();
    printed.info.length = 0;
    printed.warn.length = 0;
    live = new Set();
    usedBy = new Map();
    order = [];
    failDelete = new Map();
    journaled = [];
    journalTap.push = (ops) => journaled.push(ops as CompletedOperation[]);
    provider = {
      create: vi.fn(async (logicalId: string) => {
        const physicalId = `${logicalId}-new`;
        live.add(physicalId);
        order.push(`create ${physicalId}`);
        return { physicalId, attributes: { ...createAttributes } };
      }),
      update: vi.fn(async (_logicalId: string, physicalId: string) => ({
        physicalId,
        wasReplaced: false,
        attributes: {},
      })),
      delete: vi.fn(async (_logicalId: string, physicalId: string) => {
        order.push(`delete ${physicalId}`);
        const failure = failDelete.get(physicalId);
        if (failure !== undefined) throw failure();
        const user = (usedBy.get(physicalId) ?? []).find((id) => live.has(id));
        if (user !== undefined) {
          throw awsError(
            'ResourceConflictException',
            `Unable to delete ${physicalId}: ${user} still references it`
          );
        }
        live.delete(physicalId);
        return undefined;
      }),
      readCurrentState: vi.fn(async (physicalId: string) =>
        live.has(physicalId) ? { Name: physicalId } : RESOURCE_NOT_FOUND
      ),
      getAttribute: vi.fn(),
      disableOuterRetry: true,
    } as unknown as ResourceProvider;
  });

  /**
   * `consumers`: the stacks' records the state backend serves (`unreadable`
   * throws); `hold`: a producer with a same-run consumer (go-to-k/cdkd#7012),
   * whose cleanup waits in `heldQueue`.
   */
  let heldQueue: NestedCleanupQueue;
  function makeEngine(
    templateDeps: Record<string, string[]>,
    consumers?: {
      states: Record<string, StackState | 'unreadable'>;
      hold?: true;
    }
  ): DeployEngine {
    heldQueue = new NestedCleanupQueue();
    const registry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' as const }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    };
    return new DeployEngine(
      {
        getState: vi.fn(async (stackName: string) => {
          const state = consumers?.states[stackName];
          if (state === 'unreadable') throw new Error('AccessDenied');
          return state === undefined ? null : { state, etag: 'e' };
        }),
        listStacks: vi.fn(async () => {
          listStacksCalls++;
          return Object.keys(consumers?.states ?? {}).map((stackName) => ({
            stackName,
            region: 'us-east-1',
          }));
        }),
        saveState: vi.fn(async () => 'etag'),
        loadRollbackJournal: vi.fn().mockResolvedValue(null),
        saveRollbackJournal: vi.fn().mockResolvedValue(undefined),
        deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
        purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
        rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
        warmConnections: vi.fn().mockResolvedValue(undefined),
      } as unknown as never,
      {} as unknown as never,
      {
        getDirectDependencies: (_d: unknown, id: string) => templateDeps[id] ?? [],
      } as unknown as never,
      {} as unknown as never,
      registry as unknown as never,
      {
        concurrency: 4,
        noRollback: true,
        ...(consumers?.hold === true && { consumerCleanupQueue: heldQueue }),
      } as never,
      'us-east-1'
    );
  }

  /**
   * `replaced` are replaced create-first (old copy `<id>-old`, deferred);
   * `removed` are removed from the template. Records carry `recordDeps`.
   */
  async function deploy(opts: {
    replaced: string[];
    removed: Array<[string, string]>;
    recordDeps: Record<string, string[]>;
    templateDeps?: Record<string, string[]>;
    levels: string[][];
    /** Old copies an earlier deploy kept (`supersededResources`). */
    carried?: SupersededResourceRecord[];
  }): Promise<{ state: StackState; actualCounts: Record<string, number> }> {
    return deployOn(makeEngine(opts.templateDeps ?? {}), opts);
  }

  async function deployOn(
    engine: DeployEngine,
    opts: Parameters<typeof deploy>[0]
  ): Promise<{ state: StackState; actualCounts: Record<string, number> }> {
    const resources: Record<string, ResourceState> = {};
    for (const id of opts.replaced) {
      resources[id] = { ...record(`${id}-old`, ALIAS, opts.recordDeps[id]), attributes: { ...oldAttributes } };
      live.add(`${id}-old`);
    }
    for (const [id, type] of opts.removed) {
      resources[id] = record(`${id}-old`, type, opts.recordDeps[id]);
      live.add(`${id}-old`);
    }
    const template = {
      Resources: Object.fromEntries(
        opts.replaced.map((id) => [id, { Type: ALIAS, Properties: { Name: `${id}-new` } }])
      ),
    } as unknown as CloudFormationTemplate;
    const currentState = {
      version: 12,
      stackName,
      region: 'us-east-1',
      resources,
      outputs: {},
      ...(opts.carried !== undefined && { supersededResources: opts.carried }),
      lastModified: 0,
    } as unknown as StackState;
    const changes = new Map<string, ResourceChange>([
      ...opts.replaced.map((id) => [id, replaceChange(id)] as [string, ResourceChange]),
      ...opts.removed.map(([id, type]) => [id, deleteChange(id, type)] as [string, ResourceChange]),
    ]);
    return (await executeDeployment(
      engine,
      template,
      currentState,
      changes,
      {} as never,
      opts.levels,
      stackName,
      template,
      undefined,
      undefined,
      'etag-0'
    )) as unknown as { state: StackState; actualCounts: Record<string, number> };
  }

  const at = (entry: string): number => {
    const index = order.indexOf(entry);
    expect(index, `${entry} in ${order.join(', ')}`).toBeGreaterThanOrEqual(0);
    return index;
  };

  it('deletes the old alias before the removed old version it points at, and the deploy completes', async () => {
    usedBy.set('OldVersion-old', ['Alias-old']);

    const result = await deploy({
      replaced: ['Alias'],
      removed: [['OldVersion', VERSION]],
      recordDeps: { Alias: ['OldVersion'] },
      levels: [['Alias']],
    });

    expect(at('delete Alias-old')).toBeLessThan(at('delete OldVersion-old'));
    expect(vi.mocked(provider.delete).mock.calls.filter((c) => c[1] === 'Alias-old')).toHaveLength(
      1
    );
    expect(live.has('Alias-old')).toBe(false);
    expect(live.has('OldVersion-old')).toBe(false);
    expect(result.state.resources['OldVersion']).toBeUndefined();
    expect(result.state.resources['Alias']?.physicalId).toBe('Alias-new');
    expect(supersededResourcesOf(result.state)).toEqual([]);
    expect(printed.warn).toEqual([]);
    // One cleanup pass: the deploy's counts are today's.
    expect(result.actualCounts['deleted']).toBe(1);
    expect(result.actualCounts['deleteSkipped']).toBe(0);
  });

  it('also deletes first, dependents first, an old copy using one taken there', async () => {
    usedBy.set('OldVersion-old', ['Alias-old']);
    usedBy.set('Alias-old', ['Url-old']);

    const result = await deploy({
      replaced: ['Alias', 'Url'],
      removed: [['OldVersion', VERSION]],
      recordDeps: { Alias: ['OldVersion'], Url: ['Alias'] },
      templateDeps: { Url: ['Alias'] },
      levels: [['Alias'], ['Url']],
    });

    expect(at('delete Url-old')).toBeLessThan(at('delete Alias-old'));
    expect(at('delete Alias-old')).toBeLessThan(at('delete OldVersion-old'));
    expect(result.state.resources['OldVersion']).toBeUndefined();
    expect(supersededResourcesOf(result.state)).toEqual([]);
    expect(printed.warn).toEqual([]);
  });

  it('an old copy no removed resource uses does not wait for the removals', async () => {
    usedBy.set('OldVersion-old', ['Alias-old']);
    // `Other`'s old copy is sent while the removal still waits for the alias.
    let releaseAlias!: () => void;
    const aliasDeleted = new Promise<void>((resolve) => {
      releaseAlias = resolve;
    });
    const inner = vi.mocked(provider.delete).getMockImplementation()!;
    vi.mocked(provider.delete).mockImplementation(async (logicalId, physicalId, ...rest) => {
      if (physicalId === 'Alias-old') await aliasDeleted;
      if (physicalId === 'Other-old') releaseAlias();
      return inner(logicalId, physicalId, ...rest);
    });

    await deploy({
      replaced: ['Alias', 'Other'],
      removed: [['OldVersion', VERSION]],
      recordDeps: { Alias: ['OldVersion'] },
      levels: [['Alias', 'Other']],
    });

    expect(at('delete Other-old')).toBeLessThan(at('delete Alias-old'));
    expect(at('delete Alias-old')).toBeLessThan(at('delete OldVersion-old'));
    expect(printed.warn).toEqual([]);
  });

  it('orders a removed resource using an old copy before it, and the old copy before the removal it uses', async () => {
    // Removed `Perm` uses the old alias, which uses removed `OldVersion`: the
    // two passes could not order all three; the one pass does.
    usedBy.set('OldVersion-old', ['Alias-old']);
    usedBy.set('Alias-old', ['Perm-old']);
    await deploy({
      replaced: ['Alias'],
      removed: [
        ['OldVersion', VERSION],
        ['Perm', 'AWS::Lambda::Permission'],
      ],
      recordDeps: { Alias: ['OldVersion'], Perm: ['Alias'] },
      levels: [['Alias']],
    });

    expect(at('delete Perm-old')).toBeLessThan(at('delete Alias-old'));
    expect(at('delete Alias-old')).toBeLessThan(at('delete OldVersion-old'));
    expect(printed.warn).toEqual([]);
  });

  describe('a producer whose cleanup waits for the run consumers (go-to-k/cdkd#7204)', () => {
    const consumer = (leaf: string, sourceStack = 'MyStack'): StackState =>
      ({
        version: 12,
        stackName: 'Consumer',
        region: 'us-east-1',
        resources: {
          Integration: {
            physicalId: 'integ-1',
            resourceType: 'AWS::ApiGatewayV2::Integration',
            properties: { IntegrationUri: leaf },
            attributes: {},
            dependencies: [],
          },
        },
        outputs: {},
        imports: [{ sourceStack, sourceRegion: 'us-east-1', exportName: 'AliasArn' }],
        lastModified: 0,
      }) as unknown as StackState;

    const shape = {
      replaced: ['Alias'],
      removed: [['OldVersion', VERSION]] as Array<[string, string]>,
      recordDeps: { Alias: ['OldVersion'] },
      levels: [['Alias']],
    };

    it('holds the whole pass, the removal included, even when no consumer names the old copy', async () => {
      usedBy.set('OldVersion-old', ['Alias-old']);

      const result = await deployOn(
        makeEngine({}, { states: { Consumer: consumer('Alias-new') }, hold: true }),
        shape
      );

      // Nothing is deleted before the consumers deployed, and nothing is read.
      expect(order.filter((entry) => entry.startsWith('delete'))).toEqual([]);
      expect(listStacksCalls).toBe(0);
      expect(result.actualCounts['deleted']).toBe(0);
      expect(result.actualCounts['deleteSkipped']).toBe(0);
      expect(result.state.resources['OldVersion']?.physicalId).toBe('OldVersion-old');
      expect(heldQueue.size).toBe(1);
      expect(printed.warn).toEqual([]);
    });

    it('keeps unsent the removal an old copy an earlier deploy kept for a consumer still uses', async () => {
      usedBy.set('OldVersion-old', ['Alias-old']);
      live.add('Alias-old');
      const kept: SupersededResourceRecord = {
        logicalId: 'Alias',
        supersededAt: 1,
        heldForConsumers: true,
        state: record('Alias-old', ALIAS, ['OldVersion']),
      };

      const result = await deployOn(makeEngine({}, { states: { Consumer: consumer('Alias-old') } }), {
        replaced: [],
        removed: [['OldVersion', VERSION]],
        recordDeps: {},
        levels: [],
        carried: [kept],
      });

      expect(order).not.toContain('delete OldVersion-old');
      expect(order).not.toContain('delete Alias-old');
      expect(result.state.resources['OldVersion']?.physicalId).toBe('OldVersion-old');
      expect(result.actualCounts['deleteSkipped']).toBe(1);
      expect(printed.warn.join('\n')).toContain('but the old Alias still uses it and is kept');
    });

    it('holds by type the removal a kept row naming no dependency uses', async () => {
      live.add('Group-old');
      const kept: SupersededResourceRecord = {
        logicalId: 'Group',
        supersededAt: 1,
        heldForConsumers: true,
        state: record('Group-old', 'AWS::EC2::SecurityGroup', []),
      };

      const result = await deployOn(makeEngine({}, { states: { Consumer: consumer('Group-old') } }), {
        replaced: [],
        removed: [['Vpc', 'AWS::EC2::VPC']],
        recordDeps: {},
        levels: [],
        carried: [kept],
      });

      expect(order).not.toContain('delete Vpc-old');
      expect(result.actualCounts['deleteSkipped']).toBe(1);
    });

    it('deletes, old copy first, once no consumer names the kept row', async () => {
      usedBy.set('OldVersion-old', ['Alias-old']);
      live.add('Alias-old');
      const kept: SupersededResourceRecord = {
        logicalId: 'Alias',
        supersededAt: 1,
        heldForConsumers: true,
        state: record('Alias-old', ALIAS, ['OldVersion']),
      };

      const result = await deployOn(makeEngine({}, { states: { Consumer: consumer('Alias-new') } }), {
        replaced: [],
        removed: [['OldVersion', VERSION]],
        recordDeps: {},
        levels: [],
        carried: [kept],
      });

      expect(at('delete Alias-old')).toBeLessThan(at('delete OldVersion-old'));
      expect(result.state.resources['OldVersion']).toBeUndefined();
      expect(result.actualCounts['deleteSkipped']).toBe(0);
    });
  });
});
