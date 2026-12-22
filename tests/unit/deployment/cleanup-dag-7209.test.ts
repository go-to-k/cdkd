/**
 * go-to-k/cdkd#7209 (part 2): the cleanup phase deletes this deploy's
 * deferred old copies and the superseded entries an earlier deploy recorded
 * in ONE event-driven `DagExecutor` pass, bounded by `--concurrency` (and,
 * across passes `NestedCleanupQueue.runAll` runs side by side, by one shared
 * bound), ordered by each old copy's own record.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { removalCleanup } from '../../../src/deployment/deploy-engine/execute/cleanup-removals.js';
import { holdRemovalsOfKeptRows, keptRowsOf, runCleanupPhase } from '../../../src/deployment/deploy-engine/nested-cleanup.js';
import { retainedReferences } from '../../../src/analyzer/implicit-delete-deps.js';
import {
  type CarriedOldCopy,
  type DeferredReplacedDelete,
  retryDeferredReplacedDeletes,
} from '../../../src/deployment/deploy-engine/replacement.js';
import { cleanupDeleteOrder } from '../../../src/deployment/deploy-engine/replacement/cleanup-order.js';
import { NestedCleanupQueue } from '../../../src/deployment/nested-cleanup-scope.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { StackState, SupersededResourceRecord } from '../../../src/types/state.js';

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

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TYPE = 'AWS::Lambda::WebFunctionRevision';
const RULE = 'AWS::Events::Rule';
const BUS = 'AWS::Events::EventBus';

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('cleanupDeleteOrder (go-to-k/cdkd#7209)', () => {
  const node = (
    id: string,
    logicalId: string,
    dependencies: string[] = [],
    resourceType = TYPE,
    properties?: Record<string, unknown>
  ) => ({
    id,
    kind: id.startsWith('carried#') ? ('carried' as const) : ('deferred' as const),
    logicalId,
    resourceType,
    dependencies,
    ...(properties && { properties }),
  });

  it('an old copy depending on a logical id goes before every old copy of it, by namespaced id', () => {
    const order = cleanupDeleteOrder([
      node('deferred#Vpc', 'Vpc'),
      node('carried#0#Vpc', 'Vpc'),
      node('deferred#Subnet', 'Subnet', ['Vpc', 'Subnet']),
    ]);
    expect([...order.get('deferred#Vpc')!]).toEqual(['deferred#Subnet']);
    expect([...order.get('carried#0#Vpc')!]).toEqual(['deferred#Subnet']);
    // Its own logical id is no edge, and two old copies of one id are unordered.
    expect(order.get('deferred#Subnet')!.size).toBe(0);
  });

  it('orders by type pair: an old rule goes before an old event bus', () => {
    const order = cleanupDeleteOrder([
      node('deferred#Bus', 'Bus', [], BUS),
      node('carried#0#Rule', 'Rule', [], RULE),
    ]);
    expect([...order.get('deferred#Bus')!]).toEqual(['carried#0#Rule']);
    expect(order.get('carried#0#Rule')!.size).toBe(0);
  });

  it('drops the edges inside a cycle, keeping the ones leaving it', () => {
    const order = cleanupDeleteOrder([
      node('deferred#A', 'A', ['B', 'C']),
      node('deferred#B', 'B', ['A']),
      node('deferred#C', 'C'),
    ]);
    expect(order.get('deferred#A')!.size).toBe(0);
    expect(order.get('deferred#B')!.size).toBe(0);
    expect([...order.get('deferred#C')!]).toEqual(['deferred#A']);
  });

  it('breaks a cycle of three, and two disjoint cycles, each on its own', () => {
    const order = cleanupDeleteOrder([
      node('deferred#A', 'A', ['B']),
      node('deferred#B', 'B', ['C']),
      node('deferred#C', 'C', ['A', 'D']),
      node('deferred#D', 'D'),
      node('deferred#X', 'X', ['Y']),
      node('deferred#Y', 'Y', ['X']),
    ]);
    for (const id of ['A', 'B', 'C', 'X', 'Y']) expect(order.get(`deferred#${id}`)!.size).toBe(0);
    expect([...order.get('deferred#D')!]).toEqual(['deferred#C']);
  });

  it('a cycle of a type pair against a recorded edge keeps the recorded edge', () => {
    // Recorded: the old bus uses the old rule (bus before rule); the type pair
    // says rule before bus.
    const order = cleanupDeleteOrder([
      node('deferred#Bus', 'Bus', ['Rule'], BUS),
      node('deferred#Rule', 'Rule', [], RULE),
    ]);
    expect([...order.get('deferred#Rule')!]).toEqual(['deferred#Bus']);
    expect(order.get('deferred#Bus')!.size).toBe(0);
  });

  it('orders a composite alarm before the alarm its rule names (per-resource edge)', () => {
    const order = cleanupDeleteOrder([
      node('deferred#Child', 'Child', [], 'AWS::CloudWatch::Alarm', { AlarmName: 'child-old' }),
      node('carried#0#Parent', 'Parent', [], 'AWS::CloudWatch::CompositeAlarm', {
        AlarmRule: 'ALARM("child-old")',
      }),
    ]);
    expect([...order.get('deferred#Child')!]).toEqual(['carried#0#Parent']);
  });

  it('releases an unclaimed old EIP after an old NAT, unless the EIP already goes first (#7208)', () => {
    const order = cleanupDeleteOrder([
      node('deferred#Nat', 'Nat', [], 'AWS::EC2::NatGateway'),
      node('deferred#LateEip', 'LateEip', ['Nat'], 'AWS::EC2::EIP'),
      node('carried#0#FreeEip', 'FreeEip', [], 'AWS::EC2::EIP'),
    ]);
    // The cycle guard reads the recorded dependency: no NAT-before-EIP edge
    // against it, so the recorded order survives instead of a broken cycle.
    expect([...order.get('deferred#Nat')!]).toEqual(['deferred#LateEip']);
    expect(order.get('deferred#LateEip')!.size).toBe(0);
    expect([...order.get('carried#0#FreeEip')!]).toEqual(['deferred#Nat']);
  });

  it('a carried old copy no edge touches goes after every deferred one', () => {
    const order = cleanupDeleteOrder([
      node('deferred#A', 'A'),
      node('deferred#B', 'B'),
      node('carried#0#C', 'C'),
      node('carried#1#D', 'D', ['A']),
    ]);
    expect([...order.get('carried#0#C')!].sort()).toEqual(['deferred#A', 'deferred#B']);
    // One an edge touches keeps only its own order.
    expect(order.get('carried#1#D')!.size).toBe(0);
  });
});

describe('the cleanup pass as one DagExecutor run (go-to-k/cdkd#7209)', () => {
  let deleted: string[];
  let saved: StackState[];
  let provider: ResourceProvider;
  let listStacks: ReturnType<typeof vi.fn>;
  let getState: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    printed.info.length = 0;
    printed.warn.length = 0;
    deleted = [];
    saved = [];
    listStacks = vi.fn().mockResolvedValue([]);
    getState = vi.fn().mockResolvedValue(null);
    provider = {
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(async (_logicalId: string, physicalId: string) => {
        deleted.push(physicalId);
      }),
      getAttribute: vi.fn(),
    } as unknown as ResourceProvider;
  });

  function makeEngine(concurrency = 4): InstanceType<typeof DeployEngine> {
    const registry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' as const }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
    };
    return new DeployEngine(
      {
        getState,
        listStacks,
        saveState: vi.fn(async (_s: string, _r: string, state: StackState) => {
          saved.push(state);
          return 'etag';
        }),
      } as unknown as never,
      {} as unknown as never,
      {} as unknown as never,
      {} as unknown as never,
      registry as unknown as never,
      { concurrency, noRollback: true } as never,
      'us-east-1'
    );
  }

  function deferred(
    physicalId: string,
    retry: () => Promise<void>,
    dependencies?: string[]
  ): DeferredReplacedDelete {
    return {
      physicalId,
      resourceType: TYPE,
      provisionedBy: 'sdk',
      failureMessage: undefined,
      cleanupPhase: true,
      ...(dependencies && { dependencies }),
      retry,
    };
  }

  const counts = () => ({ updated: 0, updatePartial: 0 });

  it('dispatches a dependent as soon as what it waits for is done, not after the whole wave', async () => {
    const engine = makeEngine(4);
    const run = engine.replacementRun;
    const events: string[] = [];
    run.deferredReplacedDeletes = new Map([
      ['Subnet', deferred('subnet-old', async () => void events.push('subnet'), ['Vpc'])],
      ['Vpc', deferred('vpc-old', async () => void events.push('vpc'))],
      [
        'Slow',
        deferred('slow-old', async () => {
          await tick(30);
          events.push('slow');
        }),
      ],
    ]);
    await retryDeferredReplacedDeletes(run, engine.replacementDeps(), 'S', counts());
    // Waves would hold the old VPC behind the slow sibling of its subnet.
    expect(events).toEqual(['subnet', 'vpc', 'slow']);
  });

  it('a delete that throws stops only what waits for it; the rest of the pass still runs (#7540)', async () => {
    const engine = makeEngine(1);
    const run = engine.replacementRun;
    const events: string[] = [];
    run.deferredReplacedDeletes = new Map([
      ['Slow', deferred('slow-old', async () => void events.push('slow'))],
    ]);
    const failure = new Error('carried delete threw');
    const carriedCopy = (logicalId: string, remove: () => Promise<void>) => ({
      logicalId,
      resourceType: TYPE,
      dependencies: [],
      physicalId: `${logicalId.toLowerCase()}-old`,
      properties: {},
      remove,
    });
    await expect(
      retryDeferredReplacedDeletes(run, engine.replacementDeps(), 'S', counts(), [
        carriedCopy('Throws', async () => {
          events.push('throws');
          throw failure;
        }),
        carriedCopy('Free', async () => void events.push('free')),
      ])
    ).rejects.toBe(failure);
    // At --concurrency 1, Free becomes startable only after Throws failed.
    expect(events).toEqual(['slow', 'throws', 'free']);
  });

  it('never runs more than --concurrency deletes at once', async () => {
    const engine = makeEngine(2);
    const run = engine.replacementRun;
    let active = 0;
    let peak = 0;
    const work = async () => {
      active++;
      peak = Math.max(peak, active);
      await tick(5);
      active--;
    };
    run.deferredReplacedDeletes = new Map(
      ['A', 'B', 'C', 'D', 'E'].map((id) => [id, deferred(`${id}-old`, work)] as const)
    );
    await retryDeferredReplacedDeletes(run, engine.replacementDeps(), 'S', counts());
    expect(peak).toBe(2);
  });

  it('bounds each pass by its own --concurrency, side by side as each stack deploys', async () => {
    let active = 0;
    let peak = 0;
    const perPass: number[] = [];
    const pass = (engine: DeployEngine, index: number) => {
      let own = 0;
      perPass[index] = 0;
      const work = async () => {
        active++;
        own++;
        peak = Math.max(peak, active);
        perPass[index] = Math.max(perPass[index]!, own);
        await tick(5);
        own--;
        active--;
      };
      engine.replacementRun.deferredReplacedDeletes = new Map(
        ['A', 'B', 'C'].map((id) => [id, deferred(`${id}-old`, work)] as const)
      );
      return retryDeferredReplacedDeletes(engine.replacementRun, engine.replacementDeps(), 'S', counts());
    };
    await Promise.all([pass(makeEngine(2), 0), pass(makeEngine(2), 1)]);
    // go-to-k/cdkd#7209: no bound shared across passes, so a tree of nested
    // stacks deletes as fast as its stacks' own removal deletes did.
    expect(perPass).toEqual([2, 2]);
    expect(peak).toBe(4);
  });

  it('runAll runs side-by-side passes with the context it was given', async () => {
    const queue = new NestedCleanupQueue();
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    for (const stackName of ['R~A', 'R~B']) {
      queue.enqueue({
        stackName,
        run: async () => {
          started.push(stackName);
          if (started.length === 2) release();
          await gate;
          return { updatePartial: 0 };
        },
        abandon: vi.fn(),
        fail: () => ({ updatePartial: 0 }),
      });
    }
    await queue.runAll({ interrupted: () => false }, { info: vi.fn(), warn: vi.fn() }, 2);
    expect(started.sort()).toEqual(['R~A', 'R~B']);
  });

  it('a delete not yet started at a Ctrl-C sends nothing, and an in-memory one is named', async () => {
    const engine = makeEngine(1);
    const run = engine.replacementRun;
    const sent: string[] = [];
    run.deferredReplacedDeletes = new Map([
      [
        'A',
        deferred('a-old', async () => {
          sent.push('a');
          (engine as unknown as { interrupted: boolean }).interrupted = true;
        }),
      ],
      ['B', deferred('b-old', async () => void sent.push('b'))],
    ]);
    await retryDeferredReplacedDeletes(run, engine.replacementDeps(), 'S', counts());
    expect(sent).toEqual(['a']);
    expect(printed.warn.some((line) => line.includes('Old B') && line.includes('interrupted'))).toBe(
      true
    );
  });

  it('orders a carried old copy and a deferred one by their records, in one pass', async () => {
    const engine = makeEngine(4);
    const run = engine.replacementRun;
    const events: string[] = [];
    const copy = (logicalId: string, dependencies: string[]): CarriedOldCopy => ({
      logicalId,
      resourceType: TYPE,
      dependencies,
      physicalId: `${logicalId}-older`,
      properties: {},
      remove: async () => void events.push(`carried ${logicalId}`),
    });
    run.deferredReplacedDeletes = new Map([
      [
        'Profile',
        deferred(
          'profile-old',
          async () => {
            // Unordered, the carried role would go first.
            await tick(5);
            events.push('deferred Profile');
          },
          ['Role']
        ),
      ],
      ['Group', deferred('group-old', async () => void events.push('deferred Group'))],
    ]);
    await retryDeferredReplacedDeletes(run, engine.replacementDeps(), 'S', counts(), [
      copy('Role', []),
      copy('Member', ['Group']),
    ]);
    expect(events.indexOf('deferred Profile')).toBeLessThan(events.indexOf('carried Role'));
    // A carried user of a deferred old copy goes first (it used to wait for every deferred one).
    expect(events.indexOf('carried Member')).toBeLessThan(events.indexOf('deferred Group'));
  });

  it('a cycle among old copies still deletes every one, and what they use after them', async () => {
    const engine = makeEngine(4);
    const run = engine.replacementRun;
    const events: string[] = [];
    run.deferredReplacedDeletes = new Map([
      ['A', deferred('a-old', async () => void events.push('a'), ['B', 'C'])],
      ['B', deferred('b-old', async () => void events.push('b'), ['A'])],
      ['C', deferred('c-old', async () => void events.push('c'))],
    ]);
    await retryDeferredReplacedDeletes(run, engine.replacementDeps(), 'S', counts());
    expect([...events].sort()).toEqual(['a', 'b', 'c']);
    expect(events.indexOf('c')).toBeGreaterThan(events.indexOf('a'));
    expect(events.indexOf('c')).toBeGreaterThan(events.indexOf('b'));
  });

  it("orders deferred old copies by their records' properties (a composite alarm first)", async () => {
    const engine = makeEngine(4);
    const run = engine.replacementRun;
    const events: string[] = [];
    run.deferredReplacedDeletes = new Map([
      [
        'Child',
        {
          ...deferred('child-old', async () => void events.push('child')),
          resourceType: 'AWS::CloudWatch::Alarm',
        },
      ],
      [
        'Parent',
        {
          ...deferred('parent-old', async () => {
            await tick(5);
            events.push('parent');
          }),
          resourceType: 'AWS::CloudWatch::CompositeAlarm',
          properties: { AlarmRule: 'ALARM("child-old")' },
        },
      ],
    ]);
    await retryDeferredReplacedDeletes(run, engine.replacementDeps(), 'S', counts());
    expect(events).toEqual(['parent', 'child']);
  });

  it('a deferred old copy and a carried one of the same logical id are two nodes', async () => {
    const engine = makeEngine(4);
    const run = engine.replacementRun;
    const events: string[] = [];
    run.deferredReplacedDeletes = new Map([
      ['Role', deferred('role-old', async () => void events.push('deferred Role'))],
    ]);
    await retryDeferredReplacedDeletes(run, engine.replacementDeps(), 'S', counts(), [
      {
        logicalId: 'Role',
        resourceType: TYPE,
        dependencies: [],
        physicalId: 'role-older',
        properties: {},
        remove: async () => void events.push('carried Role'),
      },
    ]);
    expect([...events].sort()).toEqual(['carried Role', 'deferred Role']);
  });

  describe('runCleanupPhase', () => {
    const record = (
      logicalId: string,
      physicalId: string,
      dependencies: string[] = [],
      extra: { heldForConsumers?: true } = {}
    ): SupersededResourceRecord => ({
      logicalId,
      state: { physicalId, resourceType: TYPE, properties: {}, dependencies } as never,
      supersededAt: 1,
      ...extra,
    });

    async function phase(
      engine: DeployEngine,
      host: Pick<StackState, 'supersededResources'>,
      carried: SupersededResourceRecord[]
    ): Promise<void> {
      await runCleanupPhase(engine, {
        stackName: 'S',
        counts: counts(),
        completedOperations: [],
        host,
        carried,
        resources: {},
        releasedSomething: false,
      });
    }

    it('with nothing deferred or carried, reads, lists and saves nothing', async () => {
      const engine = makeEngine();
      await phase(engine, {}, []);
      expect(listStacks).not.toHaveBeenCalled();
      expect(getState).not.toHaveBeenCalled();
      expect(saved).toEqual([]);
      expect(provider.delete).not.toHaveBeenCalled();
    });

    it('deletes a carried entry before a deferred old copy it used, dropping its row', async () => {
      const engine = makeEngine();
      const role = record('Profile', 'profile-older', ['Role']);
      const host = { supersededResources: [role] };
      engine.replacementRun.deferredReplacedDeletes = new Map([
        ['Role', deferred('role-old', async () => void deleted.push('role-old'))],
      ]);
      await phase(engine, host, [role]);
      expect(deleted).toEqual(['profile-older', 'role-old']);
      expect(host.supersededResources).toBeUndefined();
    });

    it.each(['carried', 'removal'])('orders a %s app before its policy (#8260)', async (kind) => {
      const engine = makeEngine();
      const arn =
        'arn:aws:resiliencehub:us-east-1:<ACCOUNT_ID>:resiliency-policy/00000000-0000-0000-0000-000000000001';
      const app = record('App', 'app-old');
      app.state = {
        ...app.state,
        resourceType: 'AWS::ResilienceHub::App',
        observedProperties: { ResiliencyPolicyArn: arn },
      };
      engine.replacementRun.deferredReplacedDeletes = new Map([
        ['Policy', {
          ...deferred(arn, async () => void deleted.push(arn)),
          resourceType: 'AWS::ResilienceHub::ResiliencyPolicy',
        }],
      ]);
      if (kind === 'carried') {
        await phase(engine, { supersededResources: [app] }, [app]);
      } else {
        const pass = removalCleanup({
          engine,
          currentState: { resources: { App: app.state } },
          changes: new Map([['App', { resourceType: app.state.resourceType }]]),
          deleteChanges: new Set(['App']),
          stackName: 'S',
        } as never)!.pass();
        expect(pass.removals[0]?.retainedRefs).toEqual(new Set([arn]));
        expect(pass.removals[0]).not.toHaveProperty('observedProperties');
        const removals = pass.removals.map((node) => ({
          ...node,
          remove: async () => void deleted.push(node.physicalId!),
        }));
        await retryDeferredReplacedDeletes(
          engine.replacementRun,
          engine.replacementDeps(),
          'S',
          counts(),
          [],
          { ...pass, removals }
        );
      }
      expect(deleted).toEqual(['app-old', arn]);
    });

    it.each(['carried', 'removal'])('waits for the old detector before deleting its %s log group (#8260)', async (kind) => {
      const engine = makeEngine();
      const arn = 'arn:aws:logs:us-east-1:<ACCOUNT_ID>:log-group:reader';
      const group = record('Group', 'reader');
      group.state = {
        ...group.state,
        resourceType: 'AWS::Logs::LogGroup',
        attributes: { Arn: arn + ':*', Unrelated: 'not projected' },
      };
      const detector = record('Detector', 'detector');
      detector.state = {
        ...detector.state,
        resourceType: 'AWS::Logs::LogAnomalyDetector',
        observedProperties: { LogGroupArnList: [arn] },
      };
      if (kind === 'carried') {
        await phase(engine, { supersededResources: [group, detector] }, [group, detector]);
      } else {
        engine.replacementRun.deferredReplacedDeletes = new Map([
          ['Detector', {
            ...deferred('detector', async () => {
              await new Promise<void>((resolve) => setImmediate(resolve));
              deleted.push('detector');
            }),
            resourceType: detector.state.resourceType,
            retainedRefs: retainedReferences(detector.state),
          }],
        ]);
        const pass = removalCleanup({
          engine,
          currentState: { resources: { Group: group.state } },
          changes: new Map([['Group', { resourceType: group.state.resourceType }]]),
          deleteChanges: new Set(['Group']),
          stackName: 'S',
        } as never)!.pass();
        expect(pass.removals[0]).not.toHaveProperty('attributes');
        const held = new Map<string, string>();
        holdRemovalsOfKeptRows([detector], { ...pass, held });
        expect(held).toEqual(new Map([['Group', 'Detector']]));
        const removals = pass.removals.map((node) => ({
          ...node,
          remove: async () => void deleted.push(node.physicalId!),
        }));
        await retryDeferredReplacedDeletes(
          engine.replacementRun, engine.replacementDeps(), 'S', counts(), [], { ...pass, removals }
        );
      }
      expect(deleted).toEqual(['detector', 'reader']);
    });

    it('does not project an observed-only stage canary into old-copy ordering (#8260)', async () => {
      const engine = makeEngine();
      const stage = record('Stage', 'stage-old');
      stage.state = {
        ...stage.state,
        resourceType: 'AWS::ApiGateway::Stage',
        properties: { RestApiId: 'api' },
        observedProperties: { CanarySetting: { DeploymentId: 'deployment-old' } },
      };
      engine.replacementRun.deferredReplacedDeletes = new Map([
        ['Deployment', {
          ...deferred('deployment-old', async () => void deleted.push('deployment-old')),
          resourceType: 'AWS::ApiGateway::Deployment',
          properties: { RestApiId: 'api' },
        }],
      ]);
      await phase(engine, { supersededResources: [stage] }, [stage]);
      // A carried row without an edge still runs after the deferred nodes.
      expect(deleted).toEqual(['deployment-old', 'stage-old']);
    });

    it('deletes two carried entries of one logical id, dropping both rows', async () => {
      const engine = makeEngine();
      const first = record('Role', 'role-older');
      const second = record('Role', 'role-oldest');
      const host = { supersededResources: [first, second] };
      await phase(engine, host, [first, second]);
      expect([...deleted].sort()).toEqual(['role-older', 'role-oldest']);
      expect(host.supersededResources).toBeUndefined();
    });

    it('deletes a carried profile before the carried role it holds (go-to-k/cdkd#6770)', async () => {
      const engine = makeEngine();
      const role = record('Role', 'role-older');
      const profile = record('Profile', 'profile-older', ['Role']);
      const host = { supersededResources: [role, profile] };
      await phase(engine, host, [role, profile]);
      expect(deleted).toEqual(['profile-older', 'role-older']);
    });

    it("orders carried entries by their records' properties (a composite alarm first)", async () => {
      const engine = makeEngine();
      const child = record('Child', 'child-older');
      child.state = { ...child.state, resourceType: 'AWS::CloudWatch::Alarm' };
      const parent = record('Parent', 'parent-older');
      parent.state = {
        ...parent.state,
        resourceType: 'AWS::CloudWatch::CompositeAlarm',
        properties: { AlarmRule: 'ALARM("child-older")' },
      };
      const host = { supersededResources: [child, parent] };
      await phase(engine, host, [child, parent]);
      expect(deleted).toEqual(['parent-older', 'child-older']);
    });

    it('keeps a carried entry a consumer still names (go-to-k/cdkd#7017)', async () => {
      const engine = makeEngine();
      const held = record('Queue', 'https://sqs/old-queue', [], { heldForConsumers: true });
      const host = { supersededResources: [held] };
      listStacks.mockResolvedValue([{ stackName: 'Consumer', region: 'us-east-1' }]);
      getState.mockResolvedValue({
        state: {
          stackName: 'Consumer',
          region: 'us-east-1',
          resources: {
            Fn: {
              physicalId: 'fn',
              resourceType: 'AWS::Lambda::Function',
              properties: { Url: 'https://sqs/old-queue' },
            },
          },
          imports: [{ sourceStack: 'S', sourceRegion: 'us-east-1' }],
        },
      });
      await phase(engine, host, [held]);
      expect(provider.delete).not.toHaveBeenCalled();
      expect(host.supersededResources).toEqual([held]);
    });
  });
});

describe('keptRowsOf (go-to-k/cdkd#8841)', () => {
  const row = (logicalId: string, physicalId: string) =>
    ({ logicalId, supersededAt: 1, state: { physicalId, resourceType: 'AWS::IAM::AccessKey', properties: {} } }) as never;

  it('a row released from its hold (a new object) is not kept beside a still-held one', () => {
    const released = row('A', 'AKIAA');
    const held = row('B', 'AKIAB');
    const copy = { ...(released as object), heldForCredentialReaders: undefined } as never;
    expect(keptRowsOf([released, held], [copy])).toEqual([held]);
  });

  it('another resource of the same logical id is still kept', () => {
    const a = row('A', 'AKIA1');
    expect(keptRowsOf([a], [row('A', 'AKIA2')])).toEqual([a]);
  });
});
