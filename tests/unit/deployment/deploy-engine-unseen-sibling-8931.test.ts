import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);
vi.mock('../../../src/utils/logger.js', () => {
  const none = (): void => {};
  const logger = { debug: none, info: none, warn: none, error: none, child: () => logger };
  return { getLogger: () => logger };
});
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: () => 0,
    resetPhysicalIdFallbackCount: () => {},
    resolve: async (props: unknown) => props,
    resolveParameters: () => ({}),
    evaluateConditions: async () => ({}),
  })),
}));

/**
 * go-to-k/cdkd#8931: both deploy paths ask the other stacks before they save a baseline that holds
 * a member nothing in this stack explains.
 */
const NAME = 'S';
const REGION = 'us-east-1';
const TOPIC = 'arn:aws:sns:us-east-1:123456789012:t';
const FOREIGN = { Protocol: 'https', Endpoint: 'https://secret.example.com' };

const stack = (stackName: string, resources: unknown): StackState =>
  ({
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName,
    resources,
    outputs: {},
    lastModified: 0,
  }) as StackState;

const properties = { TopicName: 't' };
let live: Record<string, unknown>;
let states: Record<string, StackState>;
const listStacks = vi.fn();
const saveState = vi.fn();

async function deploy(changed: boolean): Promise<StackState> {
  const provider = {
    update: async (_l: string, physicalId: string) => ({ physicalId, wasReplaced: false }),
    readCurrentState: async () => structuredClone(live),
  };
  const next = changed ? { ...properties, DisplayName: 'new' } : properties;
  const change = {
    logicalId: 'Topic',
    changeType: changed ? 'UPDATE' : 'NO_CHANGE',
    resourceType: 'AWS::SNS::Topic',
    desiredProperties: next,
    currentProperties: properties,
  } as unknown as ResourceChange;
  const engine = new DeployEngine(
    {
      getState: async (name: string) => ({ state: structuredClone(states[name]), etag: '"1"' }),
      listStacks,
      saveState,
    } as never,
    { acquireLockWithRetry: async () => true, releaseLock: async () => {} } as never,
    {
      buildGraph: () => ({}),
      getExecutionLevels: () => [['Topic']],
      getDirectDependencies: () => [],
    } as never,
    {
      calculateDiff: async () => new Map([['Topic', change]]),
      hasChanges: () => changed,
      filterByType: (c: Map<string, ResourceChange>, type: string) =>
        [...c.values()].filter((x) => x.changeType === type),
    } as never,
    {
      getProvider: () => provider,
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: () => [],
      validateResourceTypes: () => {},
      validateResourceProperties: () => {},
    } as never,
    { dryRun: false, captureObservedState: true },
    REGION
  );
  await engine.deploy(NAME, {
    Resources: { Topic: { Type: 'AWS::SNS::Topic', Properties: next } },
  } as unknown as CloudFormationTemplate);
  return saveState.mock.calls.at(-1)![2] as StackState;
}

beforeEach(() => {
  saveState.mockResolvedValue('"2"');
  listStacks.mockResolvedValue([NAME, 'Other'].map((stackName) => ({ stackName, region: REGION })));
  states = {
    [NAME]: stack(NAME, {
      Topic: { physicalId: TOPIC, resourceType: 'AWS::SNS::Topic', properties },
    }),
    Other: stack('Other', {
      Sub: {
        physicalId: `${TOPIC}:1`,
        resourceType: 'AWS::SNS::Subscription',
        properties: { TopicArn: TOPIC, Protocol: 'https', Endpoint: '***' },
      },
    }),
  };
});

describe.each([
  ['an update', true],
  ['a deploy with no change', false],
])('the baseline %s captures', (_label, changed) => {
  it('leaves out the member another stack hides', async () => {
    live = { TopicName: 't', Subscription: [FOREIGN] };
    const saved = await deploy(changed);
    const baseline = saved.resources['Topic']!.observedProperties;
    expect(baseline).toMatchObject({ TopicName: 't' });
    expect(JSON.stringify(baseline)).not.toContain('secret.example.com');
    expect(listStacks).toHaveBeenCalledTimes(1);
  });

  it('lists no stack when every member is explained', async () => {
    live = { TopicName: 't', Subscription: [] };
    const saved = await deploy(changed);
    expect(saved.resources['Topic']!.observedProperties).toMatchObject(live);
    expect(listStacks).not.toHaveBeenCalled();
  });
});
