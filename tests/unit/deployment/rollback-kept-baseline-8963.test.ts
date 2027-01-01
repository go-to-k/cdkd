import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#8963: a rollback re-reads the resource it restored. A change made outside cdkd at a
 * property the rollback did not send stays reported by `cdkd drift`, and nothing else is.
 */

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/retry.js')>()),
  withRetry: vi.fn((fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: vi.fn(async () => []),
}));
const SECRET = 'hunter2-plaintext-8963';
const SECRET_REF = '{{resolve:secretsmanager:s8963:SecretString}}';
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    secretsManager: { send: async () => ({ SecretString: SECRET }) },
    ssm: { send: async () => ({ Parameter: { Value: 'plain-a', Type: 'String' } }) },
  }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import {
  replayFailedOperations,
  replayRollback,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
const ID = 'R';
const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];

const record = (resourceType: string, properties: Bag, extra: Partial<ResourceState> = {}): ResourceState => ({
  physicalId: 'r-1',
  resourceType,
  properties,
  attributes: {},
  dependencies: [],
  ...extra,
});

interface Cell {
  type?: string;
  /** What the template and the snapshot held before the failed deploy. */
  declared: Bag;
  snapshot?: Bag;
  /** What the failed deploy sent. */
  forward: Bag;
  /** What AWS answers after the rollback. */
  live: Bag;
  stored: Bag | undefined;
  drift: string[];
  /** The rollback names what is not back. */
  warns?: true;
  siblings?: Record<string, ResourceState>;
  extra?: Partial<ResourceState>;
  forwardExtra?: Partial<ResourceState>;
  update?: Bag;
  ctx?: Partial<RollbackExecutorContext>;
  readFails?: true;
  provider?: Bag;
  compareFails?: true;
}

const LOG_GROUP = 'AWS::Logs::LogGroup';
const tags = (Value: string) => [{ Key: 'k', Value }];
const group = (RetentionInDays: unknown, tag = 'old', more: Bag = {}): Bag => ({ RetentionInDays, Tags: tags(tag), ...more });
const hook = (LifecycleHookName: string): Bag => ({ LifecycleHookName, LifecycleTransition: 'launch' });

const CELLS: Record<string, Cell> = {
  'sent by the revert: what AWS holds now': {
    declared: { Tags: tags('old'), Cfg: { A: 1 } },
    snapshot: { Tags: tags('old'), Cfg: { A: 1, Id: 'old-id' } },
    forward: { Tags: tags('old'), Cfg: { A: 2 } },
    live: { Tags: tags('old'), Cfg: { A: 1, Id: 'new-id' } },
    stored: { Tags: tags('old'), Cfg: { A: 1, Id: 'new-id' } },
    drift: [],
  },
  'sent, as only the failed deploy declared it': {
    declared: { Tags: tags('old') },
    snapshot: { Tags: tags('old'), Cfg: 'default' },
    forward: { Tags: tags('old'), Cfg: 'forward' },
    live: { Tags: tags('old'), Cfg: 'other-default' },
    // The value from before that deploy is gone (go-to-k/cdkd#9067).
    stored: { Tags: tags('old'), Cfg: 'default' },
    drift: ['Cfg'],
    warns: true,
  },
  'not sent and declared': {
    declared: group(7),
    forward: group(7, 'new'),
    live: group(30),
    stored: group(7),
    drift: ['RetentionInDays'],
  },
  'not sent, declared, and lost by AWS': {
    declared: group(7),
    forward: group(7, 'new'),
    live: { Tags: tags('old') },
    stored: group(7),
    drift: ['RetentionInDays'],
  },
  'not sent and undeclared: what AWS holds, as after a deploy': {
    declared: group(7),
    snapshot: group(7, 'old', { LogGroupClass: 'STANDARD' }),
    forward: group(7, 'new'),
    live: group(7, 'old', { LogGroupClass: 'OUTSIDE' }),
    stored: group(7, 'old', { LogGroupClass: 'OUTSIDE' }),
    drift: [],
  },
  'not sent and unchanged, in another spelling': {
    declared: group('7'),
    snapshot: group(7),
    forward: group('7', 'new'),
    live: group(7),
    stored: group(7),
    drift: [],
  },
  'accepted before': {
    declared: group(7),
    snapshot: group(30),
    forward: group(7, 'new'),
    live: group(30),
    stored: group(30),
    drift: [],
  },
  'accepted before, then changed again': {
    declared: group(7),
    snapshot: group(30),
    forward: group(7, 'new'),
    live: group(90),
    stored: group(30),
    drift: ['RetentionInDays'],
  },
  'accepted before, and reset by an update that sends every property': {
    declared: group(7),
    snapshot: group(30),
    forward: group(7, 'new'),
    live: group(7),
    stored: group(7),
    drift: [],
  },
  'moved by the forward update and put back by the revert': {
    declared: { Tags: tags('old'), Mode: 'a' },
    snapshot: { Tags: tags('old'), Mode: 'a', Derived: 'of-a' },
    forward: { Tags: tags('old'), Mode: 'b' },
    live: { Tags: tags('old'), Mode: 'a', Derived: 'of-a' },
    stored: { Tags: tags('old'), Mode: 'a', Derived: 'of-a' },
    drift: [],
  },
  'a secret beside a change made outside cdkd': {
    declared: group(7, 'old', { Env: { Password: SECRET_REF, Mode: 'a' } }),
    forward: group(7, 'new', { Env: { Password: SECRET_REF, Mode: 'a' } }),
    live: group(7, 'old', { Env: { Password: SECRET, Mode: 'outside' } }),
    stored: group(7, 'old', { Env: { Password: SECRET_REF, Mode: 'a' } }),
    drift: ['Env.Mode'],
  },
  'a secret AWS holds as sent': {
    declared: group(7, 'old', { Env: { Password: SECRET_REF } }),
    forward: group(7, 'new', { Env: { Password: SECRET_REF } }),
    live: group(7, 'old', { Env: { Password: SECRET } }),
    stored: group(7, 'old', { Env: { Password: SECRET_REF } }),
    drift: [],
  },
  'masked: the earlier snapshot is kept whole': {
    declared: group(7),
    snapshot: group(7, 'old', { Env: '***' }),
    forward: group(7, 'new'),
    live: group(30, 'old', { Env: 'x' }),
    stored: group(7, 'old', { Env: '***' }),
    drift: ['Env', 'RetentionInDays'],
  },
  'a member a sibling added in the same deploy': {
    type: 'AWS::AutoScaling::AutoScalingGroup',
    declared: { Tags: tags('old'), LifecycleHookSpecificationList: [hook('own')] },
    forward: { Tags: tags('new'), LifecycleHookSpecificationList: [hook('own')] },
    live: { Tags: tags('old'), LifecycleHookSpecificationList: [hook('own'), hook('theirs')] },
    siblings: {
      Hook: record('AWS::AutoScaling::LifecycleHook', { ...hook('theirs'), AutoScalingGroupName: 'r-1' }, { physicalId: 'r-1|theirs' }),
    },
    stored: { Tags: tags('old'), LifecycleHookSpecificationList: [hook('own'), hook('theirs')] },
    drift: [],
  },
  'a secret a sibling wrote that an earlier snapshot holds': {
    type: 'AWS::AutoScaling::AutoScalingGroup',
    declared: { Tags: tags('old'), LifecycleHookSpecificationList: [hook('own')] },
    snapshot: {
      Tags: tags('old'),
      LifecycleHookSpecificationList: [hook('own'), { ...hook('theirs'), NotificationMetadata: SECRET }],
    },
    forward: { Tags: tags('new'), LifecycleHookSpecificationList: [hook('own')] },
    live: { Tags: tags('old'), LifecycleHookSpecificationList: [{ ...hook('own'), HeartbeatTimeout: 60 }] },
    siblings: {
      Hook: record(
        'AWS::AutoScaling::LifecycleHook',
        { ...hook('theirs'), NotificationMetadata: '***', AutoScalingGroupName: 'r-1' },
        { physicalId: 'r-1|theirs' }
      ),
    },
    stored: { Tags: tags('old'), LifecycleHookSpecificationList: [hook('own')] },
    drift: ['LifecycleHookSpecificationList'],
  },
  'a capacity AWS moved with the size the deploy sent': {
    type: 'AWS::AutoScaling::AutoScalingGroup',
    declared: { MinSize: '1', MaxSize: '4' },
    snapshot: { MinSize: '1', MaxSize: '4', DesiredCapacity: '1' },
    forward: { MinSize: '2', MaxSize: '4' },
    live: { MinSize: '1', MaxSize: '4', DesiredCapacity: '2' },
    stored: { MinSize: '1', MaxSize: '4', DesiredCapacity: '2' },
    drift: [],
  },
  'a zone a failover changed': {
    type: 'AWS::RDS::DBInstance',
    declared: { Tags: tags('old'), MultiAZ: true },
    snapshot: { Tags: tags('old'), MultiAZ: true, AvailabilityZone: 'us-east-1a' },
    forward: { Tags: tags('new'), MultiAZ: true },
    live: { Tags: tags('old'), MultiAZ: true, AvailabilityZone: 'us-east-1b' },
    stored: { Tags: tags('old'), MultiAZ: true, AvailabilityZone: 'us-east-1b' },
    drift: [],
  },
  'accepted after the failed deploy': {
    declared: group(7),
    forward: group(7, 'new'),
    forwardExtra: { observedProperties: group(30, 'new') },
    live: group(30),
    stored: group(30),
    drift: [],
  },
  'accepted after the failed deploy, at a key the older snapshot lacks': {
    declared: group(7),
    snapshot: { Tags: tags('old') },
    forward: group(7, 'new'),
    forwardExtra: { observedProperties: group(30, 'new') },
    live: group(30),
    stored: group(30),
    drift: [],
  },
  'edited at a key the older snapshot lacks': {
    declared: group(7),
    snapshot: { Tags: tags('old') },
    forward: group(7, 'new'),
    forwardExtra: { observedProperties: group(7, 'new') },
    live: group(30),
    stored: group(7),
    drift: ['RetentionInDays'],
  },
  'accepted after the failed deploy, then changed again': {
    declared: group(7),
    forward: group(7, 'new'),
    forwardExtra: { observedProperties: group(30, 'new') },
    live: group(90),
    stored: group(30),
    drift: ['RetentionInDays'],
  },
  'a removal accepted after the failed deploy': {
    declared: group(7),
    forward: group(7, 'new'),
    forwardExtra: { observedProperties: { Tags: tags('new') } },
    live: { Tags: tags('old') },
    stored: { Tags: tags('old') },
    drift: [],
  },
  'accepted after the failed deploy, and a read that fails': {
    declared: group(7),
    forward: group(7, 'new'),
    forwardExtra: { observedProperties: group(30, 'new') },
    live: group(30),
    readFails: true,
    stored: group(30),
    drift: [],
  },
  'accepted after the failed deploy, and no capture': {
    declared: group(7),
    forward: group(7, 'new'),
    forwardExtra: { observedProperties: group(30, 'new') },
    live: group(30),
    ctx: { captureObservedState: false },
    stored: group(30),
    drift: [],
  },
  'accepted after a deploy that began without a snapshot': {
    declared: group(7),
    forward: group(7, 'new'),
    forwardExtra: { observedProperties: group(30, 'new') },
    live: group(30),
    extra: { observedProperties: undefined as never },
    stored: group(30),
    drift: [],
  },
  'accepted after a deploy that began without a snapshot, and a read that fails': {
    declared: group(7),
    forward: group(7, 'new'),
    forwardExtra: { observedProperties: group(30, 'new') },
    live: group(30),
    extra: { observedProperties: undefined as never },
    readFails: true,
    stored: undefined,
    drift: ['RetentionInDays'],
  },
  'a snapshot with a masked value beside an accepted one': {
    declared: group(7, 'old', { Env: 'e' }),
    forward: group(7, 'new', { Env: 'e' }),
    forwardExtra: { observedProperties: group(30, 'new', { Env: '***' }) },
    live: group(30, 'old', { Env: 'e' }),
    stored: group(30, 'old', { Env: 'e' }),
    drift: [],
  },
  'sent for a value only the current record holds': {
    declared: group(7),
    snapshot: group(30),
    forward: group(7, 'new'),
    forwardExtra: { properties: group(14, 'new') },
    live: group(90),
    stored: group(90),
    drift: [],
  },
  'an accepted value beside a public parameter, then changed again': {
    declared: group(7, 'old', { Mode: 'x-{{resolve:ssm:/p8963}}' }),
    forward: group(7, 'new', { Mode: 'x-{{resolve:ssm:/p8963}}' }),
    forwardExtra: { observedProperties: group(7, 'new', { Mode: 'x-accepted' }) },
    live: group(7, 'old', { Mode: 'x-third' }),
    stored: group(7, 'old', { Mode: 'x-accepted' }),
    drift: ['Mode'],
  },
  'a grant added outside cdkd at an undeclared property': {
    type: 'AWS::IAM::Role',
    declared: { Description: 'old' },
    forward: { Description: 'new' },
    live: { Description: 'old', ManagedPolicyArns: ['arn:aws:iam::aws:policy/AdministratorAccess'] },
    stored: { Description: 'old' },
    drift: ['ManagedPolicyArns'],
  },
  'a grant accepted after the failed deploy at an undeclared property': {
    type: 'AWS::IAM::Role',
    declared: { Description: 'old' },
    forward: { Description: 'new' },
    forwardExtra: {
      observedProperties: { Description: 'new', ManagedPolicyArns: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] },
    },
    live: { Description: 'old', ManagedPolicyArns: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] },
    stored: { Description: 'old', ManagedPolicyArns: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] },
    drift: [],
  },
  'a capacity a scaler in the stack moves': {
    type: 'AWS::ECS::Service',
    declared: { Tags: tags('old'), DesiredCount: 1 },
    forward: { Tags: tags('new'), DesiredCount: 1 },
    live: { Tags: tags('old'), DesiredCount: 5 },
    siblings: {
      Target: record(
        'AWS::ApplicationAutoScaling::ScalableTarget',
        { ServiceNamespace: 'ecs', ScalableDimension: 'ecs:service:DesiredCount', ResourceId: 'service/c/s', MinCapacity: 1, MaxCapacity: 9 },
        { physicalId: 'service/c/s|ecs:service:DesiredCount|ecs' }
      ),
    },
    extra: { physicalId: 'arn:aws:ecs:us-east-1:123456789012:service/c/s' },
    stored: { Tags: tags('old'), DesiredCount: 5 },
    drift: [],
  },
  'an update AWS was still applying before the deploy': {
    declared: group(7),
    forward: group(7, 'new'),
    forwardExtra: { unsettledProperties: ['RetentionInDays'] },
    live: group(30),
    stored: group(30),
    drift: [],
  },
  'no earlier snapshot: compared with the template': {
    declared: group(7),
    extra: { observedProperties: undefined as never },
    forward: group(7, 'new'),
    live: group(30),
    stored: undefined,
    drift: ['RetentionInDays'],
  },
  'a read that fails: the earlier snapshot': {
    declared: group(7),
    forward: group(7, 'new'),
    live: group(30),
    readFails: true,
    stored: group(7),
    drift: ['RetentionInDays'],
  },
  'no capture: the earlier snapshot': {
    declared: group(7),
    forward: group(7, 'new'),
    live: group(30),
    ctx: { captureObservedState: false },
    stored: group(7),
    drift: ['RetentionInDays'],
  },
  'replaced by the revert: a new resource, so what AWS holds': {
    declared: group(7),
    snapshot: group(7, 'old', { Id: 'old' }),
    forward: group(7, 'new'),
    update: { physicalId: 'r-2', wasReplaced: true },
    live: group(7, 'old', { Id: 'new' }),
    stored: group(7, 'old', { Id: 'new' }),
    drift: [],
  },
};

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllEnvs());

/** The replays an automatic rollback and `cdkd rollback` share, nested children included. */
async function rollBack(arm: 'completed' | 'failed', cell: Cell, options?: Parameters<typeof replayFailedOperations>[4]) {
  const type = cell.type ?? LOG_GROUP;
  const previous = record(type, cell.declared, { observedProperties: cell.snapshot ?? cell.declared, ...cell.extra });
  const readCurrentState = vi.fn(async () => {
    if (cell.readFails) throw new Error('boom');
    return structuredClone(cell.live);
  });
  const provider = {
    create: vi.fn(),
    delete: vi.fn(),
    update: vi.fn(async () => ({ physicalId: previous.physicalId, ...cell.update })),
    readCurrentState,
    ...cell.provider,
    ...(cell.compareFails && {
      getDriftUnknownPaths: () => {
        throw new Error('compare');
      },
    }),
  };
  const { physicalId } = previous;
  const state: Record<string, ResourceState> = {
    [ID]: record(type, cell.forward, { physicalId, ...cell.forwardExtra }),
    ...structuredClone(cell.siblings),
  };
  const ctx = {
    region: 'us-east-1',
    logger,
    providerRegistry: { getProviderFor: () => ({ provider }) },
    recordEvent: () => {},
    ...cell.ctx,
  } as unknown as RollbackExecutorContext;
  const op = { logicalId: ID, changeType: 'UPDATE' as const, resourceType: type, physicalId, previousState: previous };
  const result =
    arm === 'completed'
      ? await replayRollback([{ ...op, properties: cell.forward, oldResourceRetained: false }], state, 'S', ctx)
      : await replayFailedOperations([{ ...op, attemptedProperties: cell.forward }], state, 'S', ctx, options);
  expect(result.failures).toBe(0);
  expect(provider.update).toHaveBeenCalledTimes(1);
  return { restored: state[ID]!, state, provider };
}

async function driftKeys(state: Record<string, ResourceState>, live: Bag): Promise<string[]> {
  const resource = state[ID]!;
  const changes = await computeDriftChanges({
    resource,
    logicalId: ID,
    provider: {} as never,
    comparisonBaseline: resource.observedProperties ?? resource.properties,
    aws: structuredClone(live),
    resolvePrincipalUniqueId: async () => undefined,
    readContext: buildReadCurrentStateContext({ resources: state } as never, ID),
  });
  return changes.map((c) => c.path).sort();
}

describe.each(['completed', 'failed'] as const)('the revert of a %s update', (arm) => {
  it.each(Object.entries(CELLS))('%s', async (_name, cell) => {
    const { restored, state, provider } = await rollBack(arm, cell);
    expect(restored.observedProperties).toEqual(cell.stored);
    expect(await driftKeys(state, cell.live)).toEqual(cell.drift);
    expect(JSON.stringify(restored)).not.toContain(SECRET);
    // An update AWS is still applying is polled first, as before.
    const polled = cell.forwardExtra?.unsettledProperties !== undefined;
    expect(provider.readCurrentState.mock.calls.length).toBeLessThanOrEqual(polled ? 3 : 1);
    expect(vi.mocked(logger.warn!)).toHaveBeenCalledTimes(polled || cell.warns ? 1 : 0);
  });

  it('keeps the earlier value without waiting for AWS too', async () => {
    vi.stubEnv('CDKD_NO_WAIT', 'true');
    const { restored, state } = await rollBack(arm, CELLS['not sent and declared']!);
    expect(restored.observedProperties).toEqual(group(7));
    expect(await driftKeys(state, group(30))).toEqual(['RetentionInDays']);
  });

  it('keeps the earlier value where the comparison throws, and warns of what the revert sent', async () => {
    const { restored } = await rollBack(arm, { ...CELLS['not sent and declared']!, compareFails: true });
    expect(restored.observedProperties).toEqual(group(7));
    expect(vi.mocked(logger.warn!).mock.calls.flat().join()).toMatch(/^R \(AWS::Logs::LogGroup\).*could not compare/);
  });
});

/** An automatic rollback reverts only what the failed update's accepted calls sent. */
it('reports an outside change at a key the failed update attempted and never sent', async () => {
  const cell: Cell = {
    declared: { Code: 'a', Reserved: 1 },
    snapshot: { Code: 'a', Reserved: 5 },
    forward: { Code: 'b', Reserved: 2 },
    forwardExtra: { properties: { Code: 'a', Reserved: 1 } },
    live: { Code: 'a', Reserved: 9 },
    stored: undefined,
    drift: [],
  };
  const own = { names: new Set(['Code']), items: new Map(), lateSuccess: false };
  const { state } = await rollBack('failed', cell, { previousFromRecord: new Map([[ID, own]]) });
  expect(state[ID]!.observedProperties).toEqual({ Code: 'a', Reserved: 5 });
  expect(await driftKeys(state, cell.live)).toEqual(['Reserved']);
});

it('takes the snapshot accepted after the last of two kept failures', async () => {
  const oldest = record(LOG_GROUP, group(7), { observedProperties: group(7) });
  const between = record(LOG_GROUP, group(7, 'mid'));
  const state = { [ID]: record(LOG_GROUP, group(7, 'new'), { observedProperties: group(30, 'new') }) };
  let live = group(30, 'mid');
  const provider = {
    update: vi.fn(async () => ({ physicalId: 'r-1' })),
    readCurrentState: vi.fn(async () => structuredClone(live)),
  };
  const ctx = {
    region: 'us-east-1',
    logger,
    providerRegistry: { getProviderFor: () => ({ provider }) },
    recordEvent: () => {},
  } as unknown as RollbackExecutorContext;
  const op = { logicalId: ID, changeType: 'UPDATE' as const, resourceType: LOG_GROUP, physicalId: 'r-1', oldResourceRetained: false };
  await replayRollback([{ ...op, properties: group(7, 'new'), previousState: between }], state, 'S', ctx);
  live = group(30);
  await replayRollback([{ ...op, properties: group(7, 'mid'), previousState: oldest }], state, 'S', ctx);
  expect(state[ID]!.observedProperties).toEqual(group(30));
  expect(await driftKeys(state, live)).toEqual([]);
});

it('completes an older baseline before the newer snapshot adds the key it is recognized by', async () => {
  const complete = vi.fn((_type: string, bag: Bag) => ('New' in bag ? bag : { ...bag, Conf: 'completed' }));
  const cell: Cell = {
    declared: { Code: 'a', Conf: 'c', New: 1 },
    snapshot: { Code: 'a', Conf: 'c' },
    forward: { Code: 'b', Conf: 'c', New: 1 },
    forwardExtra: { observedProperties: { Code: 'b', Conf: 'c', New: 1 } },
    live: { Code: 'a', Conf: 'c', New: 1 },
    readFails: true,
    stored: undefined,
    drift: [],
    provider: { completeOlderBaseline: complete },
  };
  const { state } = await rollBack('completed', cell);
  expect(complete.mock.calls[0]![1]).not.toHaveProperty('New');
  expect(state[ID]!.observedProperties).toMatchObject({ New: 1 });
});

