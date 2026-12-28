/**
 * go-to-k/cdkd#9634: the tag beside one that holds a secret. The baseline keeps the earlier value of a
 * tag the write did not send, and neither a deploy nor a rollback stores the secret.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const logger = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
  return { getLogger: () => logger };
});
const PLAIN = vi.hoisted(() => 'plain-secret-value');
const aws = vi.hoisted(() => ({
  config: { region: () => Promise.resolve('us-east-1') },
  sm: async (): Promise<unknown> => ({
    SecretString: JSON.stringify({ long: 'plain-secret-value' }),
    VersionId: '11111111-2222-3333-4444-555555555555',
  }),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    secretsManager: { send: aws.sm, config: aws.config },
  }),
}));
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CloudFormationClient: class {
    send = () => Promise.reject(new Error('DescribeType unavailable in this test'));
  },
}));
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SecretsManagerClient: class {
    config = aws.config;
    send = aws.sm;
    destroy(): void {}
  },
}));
vi.mock('@aws-sdk/client-kms', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  KMSClient: class {
    send = () => Promise.reject(Object.assign(new Error('no'), { name: 'AccessDeniedException' }));
    destroy(): void {}
  },
}));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getCreateOnlyPropertyPaths: async () => [['QueueName']],
}));

import { replayFailedOperations, replayRollback, type RollbackExecutorContext } from '../../../src/deployment/rollback-executor.js';
import { clearRecordedSecretExpressions } from '../../../src/deployment/secret-redaction.js';
import { withUnsentTags } from '../../../src/deployment/unsent-tags.js';
import { planTagDiff } from '../../../src/provisioning/tag-list.js';
import { sentUnshownKeysOf } from '../../../src/state/sent-unshown-keys.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { deployOnce, SECRET, type Bag } from './_held-reference-harness.js';

type Tags = Record<string, string>;
const TYPE = 'AWS::SQS::Queue';
const list = (tags: Tags): Bag[] => Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
const mapOf = (value: unknown): Tags =>
  Object.fromEntries(((value ?? []) as Bag[]).map((tag) => [tag['Key'], tag['Value']])) as Tags;

let live: Tags;
/** Whether the provider plans its tags as cdkd's own do, which says what it sent. */
let isPlanned = true;
/** Sends the difference between the two sides, and reads what AWS holds. */
const provider = {
  create: async (_id: string, _type: string, props: Bag) => {
    live = mapOf(props['Tags']);
    return { physicalId: 'q-1', attributes: {} };
  },
  update: async (_id: string, physicalId: string, _type: string, to: Bag, from: Bag) => {
    const [next, was] = [mapOf(to['Tags']), mapOf(from['Tags'])];
    if (isPlanned) planTagDiff(from['Tags'], to['Tags']);
    for (const name of Object.keys(was)) if (!(name in next)) delete live[name];
    for (const [name, value] of Object.entries(next)) if (was[name] !== value) live[name] = value;
    return { physicalId, wasReplaced: false, attributes: {} };
  },
  readCurrentState: async () => ({ QueueName: 'q', Tags: list(live) }),
};

const SECRETS: Record<string, unknown> = {
  'a reference': SECRET,
  'a text around a reference': `pre-${SECRET}`,
  'a NoEcho parameter': { Ref: 'P' },
};
const template = (color: string, secret: unknown): Bag => ({
  Parameters: { P: { Type: 'String', NoEcho: true, Default: PLAIN } },
  Resources: {
    Queue: {
      Type: TYPE,
      Properties: {
        QueueName: 'q',
        Tags: [
          { Key: 'color', Value: color },
          { Key: 'team', Value: 'core' },
          { Key: 'secret', Value: secret },
        ],
      },
    },
  },
});
async function deploy(color: string, secret: unknown, from?: StackState) {
  clearRecordedSecretExpressions();
  const run = await deployOnce({
    template: template(color, secret),
    ...(from !== undefined && { resources: from.resources, outputs: from.outputs }),
    options: { captureObservedState: true },
    provider,
  });
  expect(run.thrown).toBeUndefined();
  expect(JSON.stringify([run.saved, run.journal])).not.toContain(PLAIN);
  return run;
}
const tagsIn = (record: ResourceState): Tags => mapOf(record.observedProperties!['Tags']);

/** `failed`: AWS took the update, which then failed, so state still holds the record before it. */
async function rollBack(
  previousState: ResourceState, state: { Queue: ResourceState }, failed = false
): Promise<void> {
  const { properties } = state.Queue;
  if (failed) state.Queue = structuredClone({ ...state.Queue, properties: previousState.properties! });
  const op = { logicalId: 'Queue', changeType: 'UPDATE', resourceType: TYPE, physicalId: 'q-1', previousState };
  const result = await (failed ? replayFailedOperations : replayRollback)(
    [{ ...op, ...(failed ? { attemptedProperties: properties } : { properties, oldResourceRetained: false }) }] as never,
    state, 's',
    {
      region: 'us-east-1',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
      recordEvent: () => {},
    } as unknown as RollbackExecutorContext,
    {}
  );
  expect(result.failures).toBe(0);
}

const HAND: Record<string, (tags: Tags) => void> = {
  'edited': (tags) => (tags['team'] = 'hand'),
  'removed': (tags) => delete tags['team'],
  'left alone': () => {},
};
beforeEach(() => {
  live = {};
  isPlanned = true;
});

describe.each(Object.keys(SECRETS))('beside a tag that holds %s', (held) => {
  const secret = SECRETS[held];
  it.each(Object.keys(HAND))('a tag %s by hand', async (hand) => {
    const first = await deploy('red', secret);
    const stored = tagsIn(first.after.resources['Queue']!);
    HAND[hand]!(live);
    const second = await deploy('blue', secret, first.after);
    const record = second.after.resources['Queue']!;
    expect(live['color']).toBe('blue');
    expect(tagsIn(record)).toEqual({ ...stored, color: 'blue' });
    expect(tagsIn(record)['team']).toBe('core');

    if (typeof secret !== 'string') return;
    const state = { Queue: record };
    await rollBack(first.after.resources['Queue']!, state);
    expect(live['color']).toBe('red');
    expect(tagsIn(state.Queue)).toEqual(stored);
    expect(JSON.stringify(state)).not.toContain(PLAIN);
  });
});

describe('a tag accepted between a deploy and its rollback', () => {
  it.each([
    ['still held', 'accepted', 'accepted'],
    ['changed again', 'again', 'accepted'],
  ])('%s: the accepted value is the baseline', async (_name, held, recorded) => {
    const first = await deploy('red', 'plain');
    const second = await deploy('blue', 'plain', first.after);
    const state = { Queue: second.after.resources['Queue']! };
    state.Queue.observedProperties = {
      ...state.Queue.observedProperties, Tags: list({ color: 'blue', team: 'accepted', secret: 'plain' }),
    };
    live['team'] = held;
    await rollBack(first.after.resources['Queue']!, state);
    expect(live).toEqual({ color: 'red', team: held, secret: 'plain' });
    expect(tagsIn(state.Queue)).toEqual({ color: 'red', team: recorded, secret: 'plain' });
  });
});

describe('the tag that holds the secret itself', () => {
  it('takes the template value where only the baseline is masked', () => {
    const read = { Tags: list({ color: 'blue', secret: 'hand' }) };
    const bag = (color: string, secret: string): Bag => ({ Tags: list({ color, secret }) });
    expect(
      withUnsentTags(read, {
        resourceType: TYPE, key: 'Tags', read, before: [bag('red', 'plain')], after: bag('blue', 'plain'),
        earlier: bag('red', '***'),
      })
    ).toEqual(bag('blue', 'plain'));
  });

  it('a list masked as a whole says nothing about which tags were there', () => {
    const read = { Tags: list({ color: 'blue', access: 'a', owner: 'automation', secret: 'x' }) };
    const bag = (color: string): Bag => ({ Tags: list({ color, access: 'a', secret: 'x' }) });
    const masked = Array.from({ length: 4 }, () => ({ Key: '***', Value: '***' }));
    expect(
      withUnsentTags(read, {
        resourceType: TYPE, key: 'Tags', read, before: [bag('red')], after: bag('blue'), earlier: { Tags: masked },
      })
    ).toEqual(read);
  });

  it.each(['***', [{ Key: 'color', Value: 'red' }, '***']])('tags stored as %j are unknown, not absent', (Tags) => {
    const read = { Tags: list({ color: 'blue', access: 'hand', owner: 'automation' }) };
    const bag = (color: string): Bag => ({ Tags: list({ color, access: 'a' }) });
    expect(
      withUnsentTags(read, {
        resourceType: TYPE, key: 'Tags', read, before: [bag('red')], after: bag('blue'), earlier: { Tags },
      })
    ).toEqual({ Tags: list({ color: 'blue', access: 'a', owner: 'automation' }) });
  });

  it.each([SECRET, '***'])('is left as read where the baseline holds %s', (stored) => {
    const read = { Tags: list({ color: 'blue', secret: PLAIN, team: 'hand' }) };
    const bag = (color: string, secret: string): Bag => ({ Tags: list({ color, secret, team: 'core' }) });
    expect(
      withUnsentTags(read, {
        resourceType: TYPE, key: 'Tags', read, before: [bag('red', stored)], after: bag('blue', stored), earlier: bag('red', stored),
      })
    ).toEqual({ Tags: list({ color: 'blue', secret: PLAIN, team: 'core' }) });
  });
});

it.each([
  ['says which tags it sent', true, []],
  ['says nothing', false, ['Tags']],
] as const)('a provider that %s: the mark that refuses a revert is set only where it cannot tell (%s)', async (_name, planned, marked) => {
  isPlanned = planned;
  const first = await deploy('red', 'plain');
  live['team'] = 'hand';
  const second = await deploy('blue', 'plain', first.after);
  const record = second.after.resources['Queue']!;
  expect(tagsIn(record)['team']).toBe('core');
  expect([...sentUnshownKeysOf(record), ...(record.unsettledProperties ?? [])]).toEqual(marked);
});

it('an accepted tag does not mark the one a deploy sent, so a later edit of that one can be reverted', async () => {
  const first = await deploy('red', 'plain');
  live['team'] = 'accepted';
  first.after.resources['Queue']!.observedProperties = {
    ...first.after.resources['Queue']!.observedProperties, Tags: list(live),
  };
  const second = await deploy('blue', 'plain', first.after);
  const record = second.after.resources['Queue']!;
  expect(tagsIn(record)).toEqual({ color: 'blue', team: 'accepted', secret: 'plain' });
  expect([...sentUnshownKeysOf(record), ...(record.unsettledProperties ?? [])]).toEqual([]);
});

describe.each([
  ['a finished update', false],
  ['a failed one', true],
])('a rollback of %s', (_name, failed) => {
  const accepted = { color: 'blue', team: 'core', secret: 'plain', extra: 'x' };
  const deployed = async () => {
    const first = await deploy('red', 'plain');
    const second = await deploy('blue', 'plain', first.after);
    return { restored: first.after.resources['Queue']!, state: { Queue: second.after.resources['Queue']! } };
  };

  it.each([
    ['with a tag plan', true, 'x'],
    ['with none, where the revert may have replaced every tag', false, undefined],
  ])('keeps an accepted tag that was removed by hand, %s', async (_plan, planned, expected) => {
    isPlanned = planned;
    const { restored, state } = await deployed();
    state.Queue.observedProperties = { ...state.Queue.observedProperties, Tags: list(accepted) };
    if (failed) restored.observedProperties = { ...restored.observedProperties, Tags: list({ ...accepted, color: 'red' }) };
    await rollBack(restored, state, failed);
    expect(live).toEqual({ color: 'red', team: 'core', secret: 'plain' });
    expect(tagsIn(state.Queue)['extra']).toBe(expected);
  });

  it('takes tags the newest capture could not read as unknown', async () => {
    const { restored, state } = await deployed();
    const { Tags: _unread, ...rest } = state.Queue.observedProperties!;
    state.Queue = { ...state.Queue, observedProperties: rest, unreadKeysAtCapture: ['Tags'] };
    live['team'] = 'hand';
    await rollBack(restored, state, failed);
    expect(tagsIn(state.Queue)).toEqual({ color: 'red', team: 'core', secret: 'plain' });
  });
});
