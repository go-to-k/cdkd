import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { rollbackJournalFake } from '../_rollback-journal-fake.js';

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
 * go-to-k/cdkd#8941: both deploy paths ask the other stacks before they save a baseline that holds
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

const REFERENCE = '{{resolve:secretsmanager:s:SecretString}}';
const properties = { TopicName: 't' };
let live: Record<string, unknown>;
let states: Record<string, StackState>;
const listStacks = vi.fn();
const saveState = vi.fn();

/** `failing`: the deploy also creates `Bad`, which AWS refuses, after the rows of `creates`. */
interface Run {
  changed: boolean;
  type?: string;
  failing?: boolean;
  creates?: Record<string, { type: string; physicalId: string; properties: object }>;
}

async function deploy({ changed, type = 'AWS::SNS::Topic', failing = false, creates = {} }: Run) {
  const provider = {
    create: async (logicalId: string) => {
      if (logicalId === 'Bad') throw new Error('refused');
      return { physicalId: creates[logicalId]!.physicalId, attributes: {} };
    },
    update: async (_l: string, physicalId: string) => ({ physicalId, wasReplaced: false }),
    delete: async () => {},
    readCurrentState: async (_p: string, logicalId: string) =>
      logicalId === 'Topic' ? structuredClone(live) : undefined,
  };
  const recorded = states[NAME]!.resources['Topic']!.properties;
  const next = changed ? { ...recorded, DisplayName: 'new' } : recorded;
  const template: Record<string, object> = { Topic: { Type: type, Properties: next } };
  const changes = new Map<string, ResourceChange>();
  const change = (logicalId: string, resourceType: string, changeType: string, more: object): void =>
    void changes.set(logicalId, { logicalId, resourceType, changeType, ...more } as ResourceChange);
  change('Topic', type, changed ? 'UPDATE' : 'NO_CHANGE', {
    desiredProperties: next,
    currentProperties: recorded,
    ...(changed && {
      propertyChanges: [{ path: 'DisplayName', newValue: 'new', requiresReplacement: false }],
    }),
  });
  for (const [logicalId, row] of Object.entries(creates)) {
    template[logicalId] = { Type: row.type, Properties: row.properties, DeletionPolicy: 'Retain' };
    change(logicalId, row.type, 'CREATE', { desiredProperties: row.properties });
  }
  if (failing) {
    template['Bad'] = { Type: 'AWS::SQS::Queue', Properties: {} };
    change('Bad', 'AWS::SQS::Queue', 'CREATE', { desiredProperties: {} });
  }
  const levels = [['Topic'], Object.keys(creates), failing ? ['Bad'] : []].filter((l) => l.length > 0);
  const engine = new DeployEngine(
    {
      getState: async (name: string) =>
        states[name] ? { state: structuredClone(states[name]), etag: '"1"' } : null,
      listStacks,
      saveState,
      ...(failing &&
        rollbackJournalFake({
          appendRollbackJournalSegment: async () => {},
          loadRollbackJournal: async () => null,
          deleteRollbackJournal: async () => true,
        })),
    } as never,
    { acquireLockWithRetry: async () => true, releaseLock: async () => {} } as never,
    {
      buildGraph: () => ({}),
      getExecutionLevels: () => levels,
      getDirectDependencies: (_g: unknown, id: string) => {
        const at = levels.findIndex((level) => level.includes(id));
        return at > 0 ? levels[at - 1] : [];
      },
    } as never,
    {
      calculateDiff: async () => changes,
      hasChanges: () => changed,
      filterByType: (c: Map<string, ResourceChange>, wanted: string) =>
        [...c.values()].filter((x) => x.changeType === wanted),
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
  const run = engine.deploy(NAME, { Resources: template } as unknown as CloudFormationTemplate);
  if (failing) await expect(run).rejects.toThrow('Failed to create resource Bad');
  else await run;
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
    const saved = await deploy({ changed });
    const baseline = saved.resources['Topic']!.observedProperties;
    expect(baseline).toMatchObject({ TopicName: 't' });
    expect(JSON.stringify(baseline)).not.toContain('secret.example.com');
    expect(listStacks).toHaveBeenCalledTimes(1);
  });

  it('lists no stack when every member is explained', async () => {
    live = { TopicName: 't', Subscription: [] };
    const saved = await deploy({ changed });
    expect(saved.resources['Topic']!.observedProperties).toMatchObject(live);
    expect(listStacks).not.toHaveBeenCalled();
  });
});

const SUB = {
  physicalId: `${TOPIC}:1`,
  resourceType: 'AWS::SNS::Subscription',
  properties: { TopicArn: TOPIC, Protocol: 'https', Endpoint: '***' },
};
const LISTS = ['orphans', 'supersededResources'] as const;
const keepIn = (list: (typeof LISTS)[number], state: object): void => {
  Object.assign(states[NAME]!, { [list]: [{ logicalId: 'Sub', orphanedAt: 1, state }] });
};

describe('a redacted record this stack no longer manages', () => {
  beforeEach(() => {
    live = { TopicName: 't', Subscription: [FOREIGN] };
  });

  it.each(LISTS.flatMap((list) => [true, false].map((changed) => [list, changed] as const)))(
    'explains the member without a listing (in %s, an update: %s)',
    async (list, changed) => {
      keepIn(list, SUB);
      const saved = await deploy({ changed });
      const baseline = saved.resources['Topic']!.observedProperties;
      expect(baseline).toMatchObject({ TopicName: 't' });
      expect(JSON.stringify(saved)).not.toContain('secret.example.com');
      expect(listStacks).not.toHaveBeenCalled();
    }
  );

  it.each(LISTS)('explains it to the automatic rollback (in %s)', async (list) => {
    keepIn(list, SUB);
    states[NAME]!.resources['Topic']!.observedProperties = { TopicName: 't', Subscription: [] };
    const saved = await deploy({ changed: true, failing: true });
    const topic = saved.resources['Topic']!;
    expect(topic.properties).toEqual(properties);
    expect(topic.observedProperties).toMatchObject({ TopicName: 't' });
    expect(JSON.stringify(saved)).not.toContain('secret.example.com');
    expect(listStacks).not.toHaveBeenCalled();
  });

  it('explains it by a record of this run, which the rollback then orphans', async () => {
    states[NAME]!.resources['Topic']!.observedProperties = { TopicName: 't', Subscription: [] };
    const saved = await deploy({
      changed: true,
      failing: true,
      creates: { Sub: { ...SUB, type: SUB.resourceType, properties: { ...SUB.properties, Endpoint: REFERENCE } } },
    });
    expect(saved.orphans).toMatchObject([{ logicalId: 'Sub' }]);
    expect(saved.resources['Topic']!.properties).toEqual(properties);
    expect(JSON.stringify(saved)).not.toContain('secret.example.com');
    expect(listStacks).not.toHaveBeenCalled();
  });
});

describe('an own redacted rule moved to another port outside cdkd', () => {
  const SG = 'AWS::EC2::SecurityGroup';
  const rule = (port: number, CidrIp: string) => ({ IpProtocol: 'tcp', FromPort: port, ToPort: port, CidrIp });

  it.each(
    (['resources', ...LISTS] as const).flatMap((held) =>
      [
        { changed: true },
        { changed: false },
        { changed: true, failing: true },
      ].map((run) => [held, run] as const)
    )
  )('is not stored (record in %s, %o)', async (held, run) => {
    const state = {
      physicalId: 'sgr-1',
      resourceType: 'AWS::EC2::SecurityGroupIngress',
      properties: { GroupId: 'sg-1', ...rule(443, REFERENCE) },
    };
    states[NAME] = stack(NAME, {
      Topic: {
        physicalId: 'sg-1',
        resourceType: SG,
        properties: { GroupDescription: 'g' },
        ...(run.changed && {
          observedProperties: { GroupDescription: 'g', SecurityGroupIngress: [] },
        }),
      },
      ...(held === 'resources' && { Sub: state }),
    });
    if (held !== 'resources') keepIn(held, state);
    live = { GroupDescription: 'g', SecurityGroupIngress: [rule(8443, '198.51.100.7/32')] };
    const saved = await deploy({ ...run, type: SG });
    expect(saved.resources['Topic']!.observedProperties).toMatchObject({ GroupDescription: 'g' });
    expect(JSON.stringify(saved)).not.toContain('198.51.100.7');
    expect(listStacks).not.toHaveBeenCalled();
  });
});
