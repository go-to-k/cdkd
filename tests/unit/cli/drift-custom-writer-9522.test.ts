import { describe, expect, it } from 'vite-plus/test';
import { customWriterRevertRefusal } from '../../../src/cli/commands/drift/revert-sibling.js';
import { createCrossStackWriterLoader } from '../../../src/deployment/cross-stack-writers.js';

/**
 * go-to-k/cdkd#9522, #9523: --revert undid a queue attribute an AwsCustomResource wrote, when the
 * writer lived in a stack drift never read, or when cdkd had recorded the attribute at AWS's
 * default.
 */
const URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/Prod-Queue-abc';
const ARN = 'arn:aws:sqs:us-east-1:123456789012:Prod-Queue-abc';
const queue = {
  resourceType: 'AWS::SQS::Queue',
  physicalId: URL,
  properties: { VisibilityTimeout: 30 },
  attributes: { Arn: ARN },
  dependencies: [],
  observedProperties: { VisibilityTimeout: 30, ReceiveMessageWaitTimeSeconds: 0 },
};
const call = (attributes: Record<string, string>): string =>
  JSON.stringify({
    service: 'SQS',
    action: 'setQueueAttributes',
    parameters: { QueueUrl: URL, Attributes: attributes },
  });
const writer = (attributes: Record<string, string>, dependencies: string[] = []) => ({
  resourceType: 'Custom::AWS',
  physicalId: 'w',
  properties: { ServiceToken: 'arn:aws:lambda:x', Create: call(attributes) },
  attributes: {},
  dependencies,
});
const outcome = {
  logicalId: 'Queue',
  changes: [
    { path: 'VisibilityTimeout', stateValue: 30, awsValue: 45 },
    { path: 'ReceiveMessageWaitTimeSeconds', stateValue: 0, awsValue: 10 },
    { path: 'RedriveAllowPolicy', stateValue: undefined, awsValue: '{"redrivePermission":"denyAll"}' },
  ],
};
const report = (
  own: Record<string, unknown>,
  crossStackWriters?: Record<string, unknown>,
  observed: Record<string, unknown> = queue.observedProperties
): Parameters<typeof customWriterRevertRefusal>[1] =>
  ({
    state: { resources: { Queue: { ...queue, observedProperties: observed }, ...own } },
    crossStackWriters,
  }) as never;
const keysOf = (refusal: string | undefined): string[] =>
  /may manage (.*), which/.exec(refusal ?? '')?.[1]?.split(', ') ?? [];

describe('a custom resource of another stack that no sibling type pulls in (#9522)', () => {
  const load = (getState: () => Promise<unknown>, regionless = false) =>
    createCrossStackWriterLoader(
      { getState } as never,
      [
        { stackName: 'Prod', region: 'us-east-1' },
        { stackName: 'Cons', region: 'us-east-1' },
        ...(regionless ? [{ stackName: 'Legacy' }] : []),
      ] as never,
      { customResourceWriters: true }
    );
  const consState = async () => ({
    state: {
      resources: {
        W: writer({ RedriveAllowPolicy: 'x' }),
        T: { resourceType: 'AWS::SNS::Topic', physicalId: 't', properties: {}, attributes: {} },
      },
    },
    etag: 'e',
  });
  const prod = { resources: { Queue: queue } } as never;

  it('is read for a stack holding no type a sibling resource writes into', async () => {
    const loaded = await load(consState)('Prod', 'us-east-1', prod);
    expect(Object.values(loaded.customResourceWriters ?? {}).map((r) => r.resourceType)).toEqual([
      'Custom::AWS',
    ]);
    expect(loaded.siblings).toEqual({});
    expect(loaded.unreadableWriterStacks).toEqual([]);
  });

  it('is not read unless the caller asks for it', async () => {
    const plain = createCrossStackWriterLoader({ getState: consState } as never, [
      { stackName: 'Cons', region: 'us-east-1' },
    ]);
    expect((await plain('Prod', 'us-east-1', prod)).customResourceWriters).toBeUndefined();
  });

  it('names the stacks it could not read, a region-less record included', async () => {
    const loaded = await load(async () => Promise.reject(new Error('denied')), true)(
      'Prod',
      'us-east-1',
      prod
    );
    expect(loaded.customResourceWritersUnreadable).toEqual(['Cons', 'Legacy']);
  });

  it('lists only the undeclared key it wrote', async () => {
    const loaded = await load(consState)('Prod', 'us-east-1', prod);
    const refusal = customWriterRevertRefusal(outcome, report({}, loaded as never));
    expect(refusal).toContain('in another stack');
    expect(keysOf(refusal)).toEqual(['RedriveAllowPolicy']);
  });

  it('refuses a key recorded unset while a stack cannot be read, and only such a key', () => {
    const unreadable = { siblings: {}, unreadableWriterStacks: [], customResourceWritersUnreadable: ['Cons'] };
    expect(customWriterRevertRefusal(outcome, report({}, unreadable))).toContain(
      'may manage RedriveAllowPolicy, which'
    );
    const defaultOnly = { ...outcome, changes: outcome.changes.slice(0, 2) };
    expect(customWriterRevertRefusal(defaultOnly, report({}, unreadable))).toBeUndefined();
  });
});

describe('a key recorded at the AWS default that the custom resource sets (#9523)', () => {
  it.each([
    ['in this stack', (w: unknown) => report({ W: w })],
    ['in another stack', (w: unknown) => report({}, { siblings: {}, customResourceWriters: { W: w } } as never)],
  ])('%s', (_label, build) => {
    const dependent = ['Queue'];
    const sets = writer({ ReceiveMessageWaitTimeSeconds: '10' }, dependent);
    expect(keysOf(customWriterRevertRefusal(outcome, build(sets)))).toEqual([
      'ReceiveMessageWaitTimeSeconds',
      'RedriveAllowPolicy',
    ]);
    const other = writer({ DelaySeconds: '5' }, dependent);
    expect(keysOf(customWriterRevertRefusal(outcome, build(other)))).toEqual(['RedriveAllowPolicy']);
  });

  it('matches the key as a whole word, in either case', () => {
    const lower = writer({ receivemessagewaittimeseconds: '10' }, ['Queue']);
    expect(keysOf(customWriterRevertRefusal(outcome, report({ W: lower })))).toContain(
      'ReceiveMessageWaitTimeSeconds'
    );
    const policy = { ...outcome, changes: [{ path: 'Policy', stateValue: 'a', awsValue: 'b' }] };
    const longer = writer({ RedriveAllowPolicy: 'x' }, ['Queue']);
    expect(customWriterRevertRefusal(policy, report({ W: longer }, undefined, { Policy: 'a' }))).toBeUndefined();
  });

  it('never keeps a declared key off the revert', () => {
    const declared = writer({ VisibilityTimeout: '60' }, ['Queue']);
    expect(keysOf(customWriterRevertRefusal(outcome, report({ W: declared })))).not.toContain(
      'VisibilityTimeout'
    );
  });
});

describe('review round: what else may or may not own a key (#9522, #9523)', () => {
  it('a stack holding a sibling-writable type also names a stack it could not read', async () => {
    const role = { resourceType: 'AWS::IAM::Role', physicalId: 'r', properties: {}, attributes: {} };
    const load = createCrossStackWriterLoader(
      { getState: async () => Promise.reject(new Error('denied')) } as never,
      [{ stackName: 'Cons', region: 'us-east-1' }],
      { customResourceWriters: true }
    );
    const loaded = await load('Prod', 'us-east-1', { resources: { Queue: queue, Role: role } } as never);
    const plain = createCrossStackWriterLoader(
      { getState: async () => Promise.reject(new Error('denied')) } as never,
      [{ stackName: 'Cons', region: 'us-east-1' }]
    );
    const detection = await plain('Prod', 'us-east-1', { resources: { Queue: queue, Role: role } } as never);
    expect(detection.customResourceWritersUnreadable).toBeUndefined();
    expect(loaded.customResourceWritersUnreadable).toEqual(['Cons']);
    expect(customWriterRevertRefusal(outcome, report({}, loaded as never))).toContain(
      'may manage RedriveAllowPolicy, which'
    );
  });

  const role = { Role: { resourceType: 'AWS::IAM::Role', physicalId: 'r', properties: {} } };
  it.each([
    ['null, without a sibling-writable type', { properties: null }, {}],
    ['null, beside one', { properties: null }, role],
    ['absent, without a sibling-writable type', {}, {}],
    ['absent, beside one', {}, role],
    ['a list', { properties: [] }, {}],
  ])('a custom resource whose properties are %s counts as unreadable', async (_l, props, extra) => {
    const load = createCrossStackWriterLoader(
      {
        getState: async () => ({
          state: { resources: { W: { resourceType: 'Custom::AWS', physicalId: 'w', ...props } } },
          etag: 'e',
        }),
      } as never,
      [{ stackName: 'Cons', region: 'us-east-1' }],
      { customResourceWriters: true }
    );
    const loaded = await load('Prod', 'us-east-1', { resources: { Queue: queue, ...extra } } as never);
    expect(loaded.customResourceWritersUnreadable).toEqual(['Cons']);
  });

  it('a masked custom resource of another stack keeps off only a key recorded unset', () => {
    const masked = { resourceType: 'Custom::AWS', physicalId: 'w', properties: { Create: '***' } };
    const cross = { siblings: {}, customResourceWriters: { W: masked } };
    expect(keysOf(customWriterRevertRefusal(outcome, report({}, cross as never)))).toEqual([
      'RedriveAllowPolicy',
    ]);
  });

  it('names every owned key, and a writer that owns one', () => {
    const own = writer({ DelaySeconds: '5' }, ['Queue']);
    const sets = writer({ ReceiveMessageWaitTimeSeconds: '10' });
    const cross = { siblings: {}, customResourceWriters: { X: { ...sets, resourceType: 'Custom::Other' } } };
    const refusal = customWriterRevertRefusal(outcome, report({ W: own }, cross as never));
    expect(refusal).toContain(
      'custom resource Custom::AWS in this stack depends on this resource and may manage RedriveAllowPolicy; ' +
        'custom resource Custom::Other in another stack names this resource and may manage ' +
        'ReceiveMessageWaitTimeSeconds, which'
    );
  });
});
