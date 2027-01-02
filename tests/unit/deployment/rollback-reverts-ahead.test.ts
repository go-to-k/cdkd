/** A failed Update is reverted after the in-place reverts it depends on, and before any delete. */
import {
  noteRegeneratedNow,
  withRegeneratedSecrets,
} from '../../../src/deployment/rollback-executor/regenerated-scope.js';
import { describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { childFailedOpPasses } from '../../../src/deployment/nested-child-failed-passes.js';
import type { FailedOpReplayResult } from '../../../src/deployment/rollback-executor/types.js';
import { startSegment } from '../../../src/cli/commands/rollback/segment-finish.js';
import { replaySteps } from '../../../src/deployment/rollback-executor/plan.js';
import {
  revertsAhead,
  withOtherWaits,
  withRevertsAhead,
} from '../../../src/deployment/rollback-executor/reverts-ahead.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { mayPassBehind } from '../../../src/deployment/rollback-executor/reverts-ahead-run.js';
import { ReplayEdges, waitsOf, withOwnCounts } from '../../../src/deployment/rollback-executor/replay-wave.js';
import {
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

const SERVICE = 'AWS::ECS::Service';
const TG = 'AWS::ElasticLoadBalancingV2::TargetGroup';
const TD = 'AWS::ECS::TaskDefinition';
const SG = 'AWS::EC2::SecurityGroup';
type Props = Record<string, unknown>;

const row = (
  resourceType: string,
  physicalId: string,
  dependencies: string[] = [],
  properties: Props = {}
): ResourceState => ({
  physicalId,
  resourceType,
  properties,
  attributes: {},
  dependencies,
  provisionedBy: 'sdk',
});
const op = (
  logicalId: string,
  previousState: ResourceState,
  extra: Partial<CompletedOperation> = {}
): CompletedOperation => ({
  logicalId,
  changeType: 'UPDATE',
  resourceType: previousState.resourceType,
  provisionedBy: 'sdk',
  physicalId: previousState.physicalId,
  previousState,
  oldResourceRetained: false,
  ...extra,
});
const created = (logicalId: string, record: ResourceState): CompletedOperation => ({
  logicalId,
  changeType: 'CREATE',
  resourceType: record.resourceType,
  provisionedBy: 'sdk',
  physicalId: record.physicalId,
});
const failedUpdate = (
  logicalId: string,
  old: ResourceState,
  attempted: Props = { Attempt: 'new' }
): FailedOperation =>
  ({
    logicalId,
    changeType: 'UPDATE',
    resourceType: old.resourceType,
    provisionedBy: 'sdk',
    physicalId: old.physicalId,
    previousState: old,
    attemptedProperties: attempted,
    acceptedWrite: true,
  }) as unknown as FailedOperation;

/** An ECS service whose failed deploy also changed its target group, its task definition and a rule. */
function service(): {
  state: Record<string, ResourceState>;
  failed: FailedOperation;
  tg: CompletedOperation;
  td: CompletedOperation;
  rule: CompletedOperation;
} {
  const tg = row(TG, 'tg', [], { Path: '/' });
  const td = row(TD, 'td:1');
  const svc = row(SERVICE, 'svc', ['Tg', 'Td'], { Attempt: 'old' });
  const rule = row('AWS::EC2::SecurityGroupIngress', 'sgr-1', ['Group']);
  return {
    state: {
      Group: row(SG, 'sg'),
      Tg: { ...tg, properties: { Path: '/other' } },
      Td: row(TD, 'td:2'),
      Svc: svc,
      Rule: rule,
    },
    failed: failedUpdate('Svc', svc),
    tg: op('Tg', tg),
    td: op('Td', td, { physicalId: 'td:2', oldPhysicalIdLeftForCleanup: undefined }),
    rule: created('Rule', rule),
  };
}

/** The records as the failed deploy left them: each updated resource at a new setting. */
const changedBy = (
  ops: CompletedOperation[],
  state: Record<string, ResourceState>
): Record<string, ResourceState> => {
  const updated = new Set(ops.filter((o) => o.changeType === 'UPDATE').map((o) => o.logicalId));
  return Object.fromEntries(
    Object.entries(state).map(([id, r]) => [
      id,
      updated.has(id) ? { ...r, properties: { ...r.properties, Setting: 'new' } } : r,
    ])
  );
};

const aheadOf = (
  failed: FailedOperation,
  state: Record<string, ResourceState>,
  ops: CompletedOperation[],
  alsoFailed: FailedOperation[] = []
): { awaits: string[]; first: string[] } | undefined => {
  const found = revertsAhead([failed, ...alsoFailed], state, ops).get(failed);
  return found && { awaits: [...found.awaits].sort(), first: [...found.first].sort() };
};

describe('which reverts go ahead of a failed update', () => {
  it('the in-place ones it depends on, never a replacement or a created resource', () => {
    const { state, failed, tg, td, rule } = service();
    for (const ops of [
      [tg, td, rule],
      [rule, td, tg],
    ]) {
      expect(aheadOf(failed, state, ops)).toEqual({ awaits: ['Tg'], first: ['Tg'] });
      const steps = withRevertsAhead(
        replaySteps(ops, state),
        revertsAhead([failed], state, ops)
      ).map((step) => step.op.logicalId);
      expect(steps[0]).toBe('Tg');
      expect([...new Set(steps)].sort()).toEqual(['Rule', 'Td', 'Tg']);
    }
    expect(aheadOf(failed, state, [td, rule])).toBeUndefined();
  });

  const old = row(SERVICE, 'svc', ['Mid'], { Attempt: 'old' });
  const failed = failedUpdate('Svc', old);
  const target = row(TG, 'tg', ['Far']);
  const cases: Array<
    [
      string,
      {
        failed?: FailedOperation;
        state: Record<string, ResourceState>;
        ops: CompletedOperation[];
        alsoFailed?: FailedOperation[];
        expected: { awaits: string[]; first: string[] } | undefined;
      },
    ]
  > = [
    [
      'through a resource the deploy did not change',
      {
        state: { Svc: old, Mid: row('AWS::ECS::Cluster', 'c', ['Tg']), Tg: target },
        ops: [op('Tg', target)],
        expected: { awaits: ['Tg'], first: ['Tg'] },
      },
    ],
    [
      'through the old copy of a replaced one',
      {
        state: { Svc: old, Mid: row(TD, 'td:2'), Tg: target },
        ops: [op('Tg', target), op('Mid', row(TD, 'td:1', ['Tg']), { physicalId: 'td:2' })],
        expected: { awaits: ['Tg'], first: ['Tg'] },
      },
    ],
    [
      'and what those reverts wait for',
      {
        state: { Svc: old, Mid: row(TG, 'mid', ['Far']), Far: row(SG, 'far') },
        ops: [op('Far', row(SG, 'far')), op('Mid', row(TG, 'mid', ['Far']))],
        expected: { awaits: ['Far', 'Mid'], first: ['Far', 'Mid'] },
      },
    ],
    [
      'not one that waits for a re-create',
      {
        state: { Svc: old, Mid: row(TG, 'mid', ['Far']), Far: row(SG, 'far-2') },
        ops: [
          op('Far', row(SG, 'far-1'), { physicalId: 'far-2', oldDeletedBeforeCreate: true }),
          op('Mid', row(TG, 'mid', ['Far'])),
        ],
        expected: undefined,
      },
    ],
    [
      'not one the failed update does not reach',
      {
        state: { Svc: old, Mid: row('AWS::ECS::Cluster', 'c'), Tg: target },
        ops: [op('Tg', target)],
        expected: undefined,
      },
    ],
    [
      'not one that takes back a name an attempt of the same service holds',
      {
        failed: failedUpdate('Svc', row(SERVICE, 'svc', ['Mid'], { Name: 'x' }), { Name: 'shared' }),
        state: {
          Svc: row(SERVICE, 'svc', ['Mid'], { Name: 'x' }),
          Mid: row('AWS::ECS::CapacityProvider', 'mid', [], { Name: 'now' }),
        },
        ops: [op('Mid', row('AWS::ECS::CapacityProvider', 'mid', [], { Name: 'shared' }))],
        expected: undefined,
      },
    ],
    [
      'not one that takes back a domain name an attempt of another service holds',
      {
        failed: failedUpdate('Svc', row(SERVICE, 'svc', ['Mid']), { Alias: 'www.example.com' }),
        state: { Svc: row(SERVICE, 'svc', ['Mid']), Mid: row(TG, 'mid', [], { Alias: 'now' }) },
        ops: [op('Mid', row(TG, 'mid', [], { Alias: 'www.example.com' }))],
        expected: undefined,
      },
    ],
    [
      'one whose old value is a word the attempt of another service also uses',
      {
        failed: failedUpdate('Svc', row(SERVICE, 'svc', ['Mid']), { BasePath: '/' }),
        state: { Svc: row(SERVICE, 'svc', ['Mid']), Mid: row(TG, 'mid', [], { Path: '/bad' }) },
        ops: [op('Mid', row(TG, 'mid', [], { Path: '/' }))],
        expected: { awaits: ['Mid'], first: ['Mid'] },
      },
    ],
    [
      'not one that takes back an amount the attempt holds',
      {
        failed: failedUpdate('Svc', row(SERVICE, 'svc', ['Mid'], { Units: 1 }), { Units: 9 }),
        state: {
          Svc: row(SERVICE, 'svc', ['Mid'], { Units: 1 }),
          Mid: row('AWS::ECS::CapacityProvider', 'mid', [], { Units: 2 }),
        },
        ops: [op('Mid', row('AWS::ECS::CapacityProvider', 'mid', [], { Units: 7 }))],
        expected: undefined,
      },
    ],
    [
      'not one whose old configuration reaches another failed update',
      {
        failed: failedUpdate('Svc', row(SERVICE, 'svc', ['Mid'])),
        alsoFailed: [failedUpdate('Secret', row('AWS::SecretsManager::Secret', 'secret'))],
        state: {
          Svc: row(SERVICE, 'svc', ['Mid']),
          Mid: row(TG, 'mid'),
          Secret: row('AWS::SecretsManager::Secret', 'secret'),
        },
        ops: [op('Mid', row(TG, 'mid', ['Secret']))],
        expected: undefined,
      },
    ],
    [
      'not one an IAM update depends on',
      {
        failed: failedUpdate('Svc', row('AWS::IAM::Role', 'role', ['Mid'])),
        state: { Svc: row('AWS::IAM::Role', 'role', ['Mid']), Mid: row(TG, 'mid') },
        ops: [op('Mid', row(TG, 'mid'))],
        expected: undefined,
      },
    ],
    [
      'not a custom resource, whose update may do anything',
      {
        state: { Svc: old, Mid: row('Custom::Thing', 'mid') },
        ops: [op('Mid', row('Custom::Thing', 'mid'))],
        expected: undefined,
      },
    ],
    [
      'the policy of a role it reaches, beside a replacement its attempt reads',
      {
        state: {
          Svc: old,
          Mid: row(TD, 'td:2'),
          Role: row('AWS::IAM::Role', 'role'),
          Policy: row('AWS::IAM::Policy', 'pol', ['Role'], { PolicyName: 'pol', Roles: ['role'] }),
        },
        ops: [
          op('Policy', row('AWS::IAM::Policy', 'pol', ['Role'], { PolicyName: 'pol', Roles: ['role'] })),
          op('Mid', row(TD, 'td:1', ['Role']), { physicalId: 'td:2' }),
        ],
        expected: { awaits: ['Policy'], first: ['Policy'] },
      },
    ],
  ];
  it.each(cases)('%s', (_name, { failed: own, state, ops, alsoFailed, expected }) => {
    expect(aheadOf(own ?? failed, changedBy(ops, state), ops, alsoFailed)).toEqual(expected);
  });

  it('a revert an earlier rollback finished does not keep the ones behind it back', () => {
    const state = { Svc: old, Mid: row(TG, 'mid', ['Far']), Far: row(SG, 'far') };
    const ops = [op('Far', row(SG, 'far')), op('Mid', row(TG, 'mid', ['Far']))];
    const resumed = { ...changedBy(ops, state), Far: state.Far };
    expect(aheadOf(failed, resumed, ops)?.awaits).toContain('Mid');
  });

  it('a failed create, or an update the user orphans, waits for nothing', () => {
    const { state, failed: svc, tg } = service();
    const create = { ...svc, changeType: 'CREATE' } as FailedOperation;
    expect(revertsAhead([create], state, [tg]).size).toBe(0);
    expect(revertsAhead([svc], state, [tg], new Set(['Svc'])).size).toBe(0);
    expect(revertsAhead([svc], state, [tg], new Set(['Tg'])).size).toBe(0);
  });

  it('a secret whose revert generates a new value keeps its place before what reads it', () => {
    const secret = row('AWS::SecretsManager::Secret', 'arn:s', ['Key'], {
      GenerateSecretString: { PasswordLength: 20 },
    });
    const key = op('Key', row('AWS::KMS::Key', 'k'));
    const state = { Key: row('AWS::KMS::Key', 'k', [], { Setting: 'new' }), Secret: secret };
    const regenerates = failedUpdate('Secret', secret, { GenerateSecretString: { PasswordLength: 30 } });
    const keeps = failedUpdate('Secret', secret, { ...secret.properties, Description: 'new' });
    expect(aheadOf(keeps, state, [key])).toEqual({ awaits: ['Key'], first: ['Key'] });
    expect(aheadOf(regenerates, state, [key])).toBeUndefined();
  });

  it('no revert passes an account-wide setting it had behind it', () => {
    const stage = row('AWS::ApiGateway::Stage', 'prod');
    const plan = row('AWS::ApiGateway::UsagePlan', 'plan', ['Stage'], { Attempt: 'old' });
    const account = op('Account', row('AWS::ApiGateway::Account', 'acct'));
    const ofStage = op('Stage', stage);
    const state = changedBy([account, ofStage], {
      Account: row('AWS::ApiGateway::Account', 'acct'),
      Stage: stage,
      Plan: plan,
    });
    const failed = failedUpdate('Plan', plan);
    // The replay takes the operations in reverse order of their completion.
    expect(aheadOf(failed, state, [ofStage, account])).toBeUndefined();
    expect(aheadOf(failed, state, [account, ofStage])).toEqual({ awaits: ['Stage'], first: ['Stage'] });
  });

  it('`cdkd rollback --revert-failed` splits the same way', () => {
    const { state, failed: svc, tg, td } = service();
    const args = {
      operations: [tg, td],
      stateResources: state,
      newerIds: new Set<string>(),
      orphanLogicalIds: new Set<string>(),
      moves: new Map(),
    };
    const start = startSegment(args as never, [svc], 's');
    if (start.kind !== 'run') throw new Error('refused');
    expect(start.passes.now).toEqual([]);
    expect(start.passes.late).toEqual([svc]);
    expect([...start.passes.ahead!.get(svc)!.awaits]).toEqual(['Tg']);
  });
});

/** Runs the replay; `refuse` answers each revert, given whether the failed update was reverted. */
async function run(
  refuse: (id: string, serviceReverted: boolean) => Error | undefined = () => undefined,
  interruptAfter?: string | ((call: string, calls: readonly string[]) => boolean),
  world: ReturnType<typeof service> & {
    others?: CompletedOperation[];
    only?: CompletedOperation[];
    /** What the failed update waits for besides. */
    alsoAwaits?: string[];
  } = service(),
  /** Whether the failed update's own revert succeeds. */
  lands = true,
  onDelete?: () => void
): Promise<{ calls: string[]; most: number; failures: number; interrupted: boolean; lines: string[]; state: Record<string, ResourceState> }> {
  const { state, failed, tg, td, rule, others = [] } = world;
  let open = 0;
  let most = 0;
  const calls: string[] = [];
  const lines: string[] = [];
  let reverted = false;
  let stop = false;
  const note = (call: string): void => {
    calls.push(call);
    if (typeof interruptAfter === 'function' ? interruptAfter(call, calls) : call === interruptAfter) {
      stop = true;
    }
  };
  const say = (message: string): void => void lines.push(message);
  const logger = { debug: () => undefined, info: say, warn: say, error: say, setLevel: () => undefined, child: () => logger } as never;
  const provider = {
    create: async (id: string) => {
      note(`create ${id}`);
      return { physicalId: `${id.toLowerCase()}-again`, attributes: {} };
    },
    update: async (id: string, physicalId: string) => {
      note(`update ${id}`);
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 1));
      open--;
      const error = refuse(id, reverted);
      if (error !== undefined) throw error;
      return { physicalId, attributes: {} };
    },
    delete: async (id: string) => {
      note(`delete ${id}`);
      onDelete?.();
    },
    getAttribute: vi.fn(),
  };
  const ops = world.only ?? [tg, ...others, td, rule];
  const ahead = withOtherWaits(
    revertsAhead([failed], state, ops),
    new Map(world.alsoAwaits ? [[failed, new Set(world.alsoAwaits)]] : [])
  );
  const result = await replayRollback(
    ops,
    state,
    's',
    {
      logger,
      region: 'us-east-1',
      providerRegistry: {
        getProvider: () => provider,
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      },
    } as unknown as RollbackExecutorContext,
    {
      isInterrupted: () => stop,
      failedOperations: [failed],
      heldReaders: new Set(['Svc']),
      lateFailedOps: {
        ops: [failed],
        awaits: new Map([...ahead].map(([f, { awaits }]) => [f, awaits])),
        ahead,
        run: async () => {
          note('revert Svc');
          reverted = true;
          return { interrupted: false, movedUpstreams: [], reverted: lands ? ['Svc'] : [] };
        },
      },
    }
  );
  return { calls, most, failures: result.failures, interrupted: result.interrupted, lines, state };
}

describe('the replay with reverts ahead of a failed update', () => {
  it('reverts the target group, then the service, and only then deletes', async () => {
    const { calls, failures } = await run();
    expect(calls.slice(0, 2)).toEqual(['update Tg', 'revert Svc']);
    expect(calls.slice(2).every((call) => call.startsWith('delete'))).toBe(true);
    expect(failures).toBe(0);
  });

  const several = (): ReturnType<typeof service> & { others: CompletedOperation[] } => {
    const world = service();
    const ids = ['Tg2', 'Tg3', 'Tg4'];
    const old = (id: string): ResourceState => row(TG, id.toLowerCase(), [], { Path: '/' });
    for (const id of ids) world.state[id] = { ...old(id), properties: { Path: '/other' } };
    world.state['Svc']!.dependencies!.push(...ids);
    return { ...world, others: ids.map((id) => op(id, old(id))) };
  };

  it('runs the ones that do not depend on each other together', async () => {
    const { calls, most, failures } = await run(undefined, undefined, several());
    expect(most).toBe(4);
    expect(calls.indexOf('revert Svc')).toBe(4);
    expect(failures).toBe(0);
  });

  it('sends one refused beside others again behind the failed update, not before it', async () => {
    const { calls, failures } = await run(
      (id, serviceReverted) => (id === 'Tg3' && !serviceReverted ? new Error('ResourceInUse') : undefined),
      undefined,
      several()
    );
    expect(calls.indexOf('revert Svc')).toBe(4);
    expect(calls[5]).toBe('update Tg3');
    expect(failures).toBe(0);
  });

  it('sends one a neighbour blocked again behind its neighbours, as any wave does', async () => {
    let refused = false;
    const { calls, failures } = await run(
      (id) => {
        if (id !== 'Tg3' || refused) return undefined;
        refused = true;
        return Object.assign(new Error('Another operation is running'), { name: 'ConflictException' });
      },
      undefined,
      several()
    );
    expect(calls.filter((call) => call === 'update Tg3')).toHaveLength(2);
    expect(calls.lastIndexOf('update Tg3')).toBeLessThan(calls.indexOf('revert Svc'));
    expect(failures).toBe(0);
  });

  it.each([
    ['moves the service to a dependency re-created after its revert', true, 'sg-again'],
    ['leaves a service whose revert failed for the next rollback', false, 'sg-old'],
  ])('%s', async (_label, lands, group) => {
    const world = service();
    const svc = row(SERVICE, 'svc', ['Tg', 'Sg'], { Groups: ['sg-old'] });
    world.state['Svc'] = svc;
    world.state['Sg'] = row(SG, 'sg-new', [], { Description: 'new' });
    const sg = op('Sg', row(SG, 'sg-old', [], { Description: 'old' }), { physicalId: 'sg-new' });
    const { calls, failures, state } = await run(undefined, undefined, { ...world, failed: failedUpdate('Svc', svc), only: [world.tg, sg] }, lands);
    expect(calls.slice(0, 2)).toEqual(['update Tg', 'revert Svc']);
    expect(calls.indexOf('create Sg')).toBeGreaterThan(1);
    expect(calls.filter((call) => call === 'update Svc')).toHaveLength(lands ? 1 : 0);
    expect(state['Svc']!.properties).toEqual({ Groups: [group] });
    expect(failures).toBe(0);
  });

  it.each([SERVICE, 'AWS::SSM::Parameter'])('never sends the revert of an %s twice, beside others too', async (type) => {
    const world = several();
    world.others = world.others!.map((other) =>
      other.logicalId === 'Tg3' ? { ...other, resourceType: type, previousState: { ...other.previousState!, resourceType: type } } : other
    );
    world.state['Tg3'] = { ...world.state['Tg3']!, resourceType: type };
    const { calls, failures } = await run((id) => (id === 'Tg3' ? new Error('denied') : undefined), undefined, world);
    expect(calls.filter((call) => call === 'update Tg3')).toHaveLength(1);
    expect(failures).toBe(1);
  });

  it('keeps its wait for its own dependencies beside another wait', () => {
    const { state, failed, tg } = service();
    const ahead = revertsAhead([failed], state, [tg]);
    const merged = withOtherWaits(ahead, new Map([[failed, new Set(['Tg'])]])).get(failed)!;
    expect([...merged.awaits].sort()).toEqual([...new Set(['Tg', ...failed.previousState!.dependencies!])].sort());
    expect(withOtherWaits(ahead, new Map()).get(failed)).toEqual(ahead.get(failed));
  });

  it('runs a revert AWS refuses there once more, behind the failed update', async () => {
    const inUse = (id: string, serviceReverted: boolean): Error | undefined =>
      id === 'Tg' && !serviceReverted ? new Error('ResourceInUse') : undefined;
    const { calls, failures, state, lines } = await run(inUse);
    expect(calls.slice(0, 3)).toEqual(['update Tg', 'revert Svc', 'update Tg']);
    expect(failures).toBe(0);
    expect(state['Tg']!.properties).toEqual({ Path: '/' });
    expect(lines.some((line) => line.includes('trying again after it'))).toBe(true);
  });

  /** `Tg2` and `Tg3` were on the old target group, each waiting for the one before it. */
  const chained = (): ReturnType<typeof several> => {
    const world = several();
    for (const [{ logicalId, previousState }, before] of [
      [world.others[0]!, 'Tg'],
      [world.others[1]!, 'Tg2'],
    ] as const) {
      previousState!.dependencies = [before];
      world.state[logicalId]!.dependencies = [before];
    }
    return world;
  };

  it('runs what waits for a refused revert behind it, never before it', async () => {
    const { calls, failures, state } = await run(
      (id, serviceReverted) => {
        if (serviceReverted) return undefined;
        if (id === 'Tg') return new Error('ResourceInUse');
        return id === 'Tg4' ? undefined : new Error('its target group is still the new one');
      },
      undefined,
      chained()
    );
    expect(calls.slice(0, 6)).toEqual([
      'update Tg4',
      'update Tg',
      'revert Svc',
      'update Tg',
      'update Tg2',
      'update Tg3',
    ]);
    expect(failures).toBe(0);
    for (const id of ['Tg', 'Tg2', 'Tg3', 'Tg4']) expect(state[id]!.properties).toEqual({ Path: '/' });
  });

  it('keeps what waits for a refused revert through one an earlier rollback finished behind it', async () => {
    const world = chained();
    world.state['Tg2'] = structuredClone(world.others[0]!.previousState!);
    const { calls, failures } = await run(
      (id, serviceReverted) => (id === 'Tg' && !serviceReverted ? new Error('ResourceInUse') : undefined),
      undefined,
      world
    );
    expect(calls.lastIndexOf('update Tg')).toBeGreaterThan(calls.indexOf('revert Svc'));
    expect(calls.indexOf('update Tg3')).toBeGreaterThan(calls.lastIndexOf('update Tg'));
    expect(failures).toBe(0);
  });

  it('reports a refused revert before any other step when the failed update waits for something else too', async () => {
    const { calls, failures } = await run(
      (id) => (id === 'Tg' ? new Error('ResourceInUse') : undefined),
      undefined,
      { ...chained(), alsoAwaits: ['Td'] }
    );
    expect(calls.lastIndexOf('update Tg')).toBeLessThan(calls.indexOf('update Tg2'));
    expect(calls.indexOf('update Tg3')).toBeLessThan(calls.findIndex((call) => call.startsWith('delete')));
    expect(calls.indexOf('update Tg2')).toBeLessThan(calls.indexOf('revert Svc'));
    expect(failures).toBe(1);
  });

  it('does not report one an earlier rollback finished as left behind a refused revert', async () => {
    const world = chained();
    world.state['Tg2'] = structuredClone(world.others[0]!.previousState!);
    const { lines, failures } = await run(
      (id) => (id === 'Tg' ? new Error('ResourceInUse') : undefined),
      'revert Svc',
      world
    );
    const left = lines.filter((line) => line.includes('was not rolled back'));
    expect(left).toHaveLength(1);
    expect(left[0]).toContain('Tg3');
    expect(failures).toBe(2);
  });

  it('a revert not sent leaves no value for the steps that read the same secret', async () => {
    const counts = { failures: 0, warnings: 0, skipped: 0, interrupted: false } as never;
    expect(await withOwnCounts(counts, async () => 'not-sent')).toBe('incomplete');
    expect(await withOwnCounts(counts, async () => undefined)).toBe('done');
  });

  it('is interrupted when a Ctrl-C leaves only what waited for a refused revert', async () => {
    const world = chained();
    const { calls, interrupted } = await run(
      (id, serviceReverted) => (id === 'Tg' && !serviceReverted ? new Error('ResourceInUse') : undefined),
      (call, sent) => call === 'update Tg' && sent.includes('revert Svc'),
      { ...world, only: [world.tg, ...world.others] }
    );
    expect(calls.at(-1)).toBe('update Tg');
    expect(calls).not.toContain('update Tg2');
    expect(interrupted).toBe(true);
  });

  it('names what an interrupt kept behind a refused revert', async () => {
    const { calls, lines } = await run(
      (id) => (id === 'Tg' ? new Error('ResourceInUse') : undefined),
      'revert Svc',
      chained()
    );
    expect(calls).toEqual(['update Tg4', 'update Tg', 'revert Svc']);
    for (const id of ['Tg2', 'Tg3']) {
      expect(lines.some((line) => line.includes(`${id} was not rolled back: the rollback was interrupted`))).toBe(true);
    }
  });

  it('names the failed update when a later step generates a secret it reads again', async () => {
    const said = async (address: string, version = '', part = 'SecretString:password'): Promise<string[]> => {
      const world = service();
      world.state['Svc']!.properties = {
        Pw: `{{resolve:secretsmanager:db:${part}::${version}}}`,
      };
      const { lines } = await withRegeneratedSecrets(() =>
        run(undefined, undefined, structuredClone(world), true, () => noteRegeneratedNow([address]))
      );
      return lines.filter((line) => line.includes('Svc was not restored after a secret it reads'));
    };
    expect(await said('db')).toHaveLength(1);
    expect(await said('other')).toEqual([]);
    expect(await said('db', 'v1-of-the-secret')).toEqual([]);
    expect(await said('db', 'v1-of-the-secret', 'SecretBinary:')).toEqual([]);
  });

  it('does not send a revert again for missing permissions, or one of an ECS service', async () => {
    const denied = new Error('wrapped', {
      cause: Object.assign(new Error('not authorized to change what is in use'), { name: 'AccessDeniedException' }),
    });
    const { calls, failures } = await run((id) => (id === 'Tg' ? denied : undefined));
    expect(calls.filter((call) => call === 'update Tg')).toHaveLength(1);
    expect(failures).toBe(1);
    const inUse = new Error('ResourceInUse');
    expect(mayPassBehind(op('Tg', row(TG, 'tg')), inUse)).toBe(true);
    expect(mayPassBehind(op('Svc', row(SERVICE, 'svc')), inUse)).toBe(false);
    // Refused whatever else runs: a second send fails the same way.
    expect(mayPassBehind(op('Tg', row(TG, 'tg')), markNonRetryable(new Error('used by version 1')))).toBe(false);
    // The failed update's revert may have resolved the value the deploy wrote.
    expect(mayPassBehind(op('Secret', row('AWS::SecretsManager::Secret', 's')), inUse)).toBe(false);
    expect(mayPassBehind(op('Param', row('AWS::SSM::Parameter', 'p')), inUse)).toBe(false);
    const typed = Object.assign(new Error('refused'), { name: 'ResourceInUseException' });
    expect(mayPassBehind(op('Tg', row(TG, 'tg')), typed)).toBe(true);
  });

  it('counts a revert refused both times once', async () => {
    const { calls, failures } = await run((id) => (id === 'Tg' ? new Error('ResourceInUse') : undefined));
    expect(calls.filter((call) => call === 'update Tg')).toHaveLength(2);
    expect(failures).toBe(1);
  });

  it('counts a refused revert an interrupt kept from running again', async () => {
    const { calls, failures } = await run(
      (id) => (id === 'Tg' ? new Error('ResourceInUse') : undefined),
      'revert Svc'
    );
    expect(calls).toEqual(['update Tg', 'revert Svc']);
    expect(failures).toBe(1);
  });
});

it('moving reverts ahead keeps the order of every pair the replay orders (random stacks)', () => {
  const types = [TG, SG, TD, 'AWS::IAM::Policy', 'AWS::SQS::Queue'];
  let moved = 0;
  const node = fc.record({
    type: fc.constantFrom(...types),
    kind: fc.constantFrom('update', 'update', 'replace', 'deleteFirst', 'create', 'none'),
    deps: fc.array(fc.nat(5), { maxLength: 3 }),
    shared: fc.nat(3),
  });
  fc.assert(
    fc.property(
      fc.array(node, { minLength: 2, maxLength: 6 }),
      fc.array(fc.nat(5), { minLength: 1, maxLength: 3 }),
      fc.array(fc.nat(1000), { minLength: 6, maxLength: 6 }),
      (nodes, reads, shuffle) => {
        const idsBelow = (deps: number[], below: number): string[] => [
          ...new Set(deps.filter((d) => d < below).map((d) => `R${d}`)),
        ];
        const state: Record<string, ResourceState> = {};
        const ops: CompletedOperation[] = [];
        nodes.forEach(({ type, kind, deps, shared }, i) => {
          const id = `R${i}`;
          const names = { Name: `slot-${shared}`, Roles: ['role'], PolicyName: `p${shared}` };
          const before = row(type, `old-${i}-x`, idsBelow(deps, i), names);
          const now = row(type, `old-${i}-x`, idsBelow(deps, i), { ...names, Name: `slot-${i % 3}` });
          if (kind === 'none') state[id] = before;
          else if (kind === 'create') {
            state[id] = now;
            ops.push(created(id, now));
          } else if (kind === 'update') {
            state[id] = now;
            ops.push(op(id, before));
          } else {
            state[id] = { ...now, physicalId: `new-${i}-x` };
            ops.push(
              op(id, before, {
                physicalId: `new-${i}-x`,
                ...(kind === 'deleteFirst' && { oldDeletedBeforeCreate: true }),
              })
            );
          }
        });
        const svc = row(SERVICE, 'svc', idsBelow(reads, nodes.length), { Attempt: 'old' });
        state['Svc'] = svc;
        const failed = failedUpdate('Svc', svc);
        ops.sort((a, b) => shuffle[Number(a.logicalId.slice(1))]! - shuffle[Number(b.logicalId.slice(1))]!);
        const edges = new ReplayEdges();
        const before = replaySteps(ops, state, new Set(), undefined, undefined, (a, b) => edges.add(a, b));
        const ahead = revertsAhead([failed], state, ops);
        const after = withRevertsAhead(before, ahead);
        expect(new Set(after)).toEqual(new Set(before));
        expect(after).toHaveLength(before.length);
        waitsOf(before, edges, state).forEach((earlier, at) => {
          for (const first of earlier) {
            expect(after.indexOf(before[first]!)).toBeLessThan(after.indexOf(before[at]!));
          }
        });
        const own = ahead.get(failed);
        if (own === undefined) return;
        if (after.some((step, at) => step !== before[at])) moved++;
        // Nothing but an in-place revert runs before the failed update's turn.
        const last = Math.max(...after.map((step, at) => (own.awaits.has(step.op.logicalId) ? at : -1)));
        for (const step of after.slice(0, last + 1)) {
          expect(step.op.changeType).toBe('UPDATE');
          expect(step.op.physicalId).toBe(step.op.previousState!.physicalId);
        }
      }
    ),
    { numRuns: 1500 }
  );
  expect(moved).toBeGreaterThan(20);
});

describe('the failed operations of a nested child', () => {
  const handler = 'arn:aws:lambda:us-east-1:123456789012:function:handler';
  const record = row('Custom::Thing', 'thing', ['Fn'], { ServiceToken: handler });
  const state = {
    Thing: record,
    Fn: row('AWS::Lambda::Function', 'handler', [], { Setting: 'new' }),
    Alone: row(SG, 'alone'),
  };
  const thing = { ...failedUpdate('Thing', record), resourceType: 'Custom::Thing' };
  const alone = { ...failedUpdate('Alone', state.Alone), resourceType: SG };

  it('runs one that waits for its handler from inside the completed replay, the others first', async () => {
    const ran: string[][] = [];
    const replay = async (ops: FailedOperation[]): Promise<FailedOpReplayResult> => {
      ran.push(ops.map((failed) => failed.logicalId));
      return { failures: 1, warnings: 2, remainingFailedOps: [] } as unknown as FailedOpReplayResult;
    };
    const fn = op('Fn', row('AWS::Lambda::Function', 'handler', [], { Setting: 'old' }));
    const { late, counts } = await childFailedOpPasses([thing, alone], [fn], state, new Map() as never, replay);
    expect(ran).toEqual([['Alone']]);
    expect([...late.heldReaders!]).toEqual(['Thing']);
    await late.lateFailedOps!.run(late.lateFailedOps!.ops as FailedOperation[], undefined as never);
    expect(ran).toEqual([['Alone'], ['Thing']]);
    expect(counts).toEqual({ failures: 2, warnings: 4 });
  });
});
