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
  getAwsClients: () => ({ secretsManager: { send: async () => ({ SecretString: SECRET }) } }),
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
  siblings?: Record<string, ResourceState>;
  extra?: Partial<ResourceState>;
  forwardExtra?: Partial<ResourceState>;
  update?: Bag;
  ctx?: Partial<RollbackExecutorContext>;
  readFails?: true;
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
    stored: { Tags: tags('old'), Cfg: 'other-default' },
    drift: [],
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
  'not sent and undeclared': {
    declared: group(7),
    snapshot: group(7, 'old', { LogGroupClass: 'STANDARD' }),
    forward: group(7, 'new'),
    live: group(7, 'old', { LogGroupClass: 'OUTSIDE' }),
    stored: group(7, 'old', { LogGroupClass: 'STANDARD' }),
    drift: ['LogGroupClass'],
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
    stored: group(30),
    drift: ['RetentionInDays'],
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
  'a grant added outside cdkd where the snapshot has none': {
    type: 'AWS::IAM::Role',
    declared: { Description: 'old' },
    forward: { Description: 'new' },
    live: { Description: 'old', ManagedPolicyArns: ['arn:aws:iam::aws:policy/AdministratorAccess'] },
    stored: { Description: 'old' },
    drift: ['ManagedPolicyArns'],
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
async function rollBack(arm: 'completed' | 'failed', cell: Cell) {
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
      : await replayFailedOperations([{ ...op, attemptedProperties: cell.forward }], state, 'S', ctx);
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
    const reads = cell.forwardExtra ? 3 : 1;
    expect(provider.readCurrentState.mock.calls.length).toBeLessThanOrEqual(reads);
    expect(vi.mocked(logger.warn!)).toHaveBeenCalledTimes(cell.forwardExtra ? 1 : 0);
  });

  it('keeps the earlier value without waiting for AWS too', async () => {
    vi.stubEnv('CDKD_NO_WAIT', 'true');
    const { restored, state } = await rollBack(arm, CELLS['not sent and declared']!);
    expect(restored.observedProperties).toEqual(group(7));
    expect(await driftKeys(state, group(30))).toEqual(['RetentionInDays']);
  });
});
