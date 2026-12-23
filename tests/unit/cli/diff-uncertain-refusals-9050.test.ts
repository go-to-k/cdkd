import { describe, expect, it } from 'vite-plus/test';
import { deployRefusalWarnings } from '../../../src/cli/commands/diff-recursive/refusals.js';
import type { RedactedAttributeRead } from '../../../src/deployment/intrinsic-resolver/context/refusals.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

const ON_GATE = { 'Fn::If': ['Gate', 'x', 'y'] };

const record = (resourceType: string, extra: object = {}): ResourceState =>
  ({
    physicalId: 'p',
    resourceType,
    properties: {},
    attributes: {},
    provisionedBy: 'sdk',
    ...extra,
  }) as ResourceState;

const change = (
  logicalId: string,
  resourceType: string,
  replacing: string[],
  properties: Record<string, unknown> = {},
  changeType: ResourceChange['changeType'] = 'UPDATE'
): ResourceChange =>
  ({
    logicalId,
    changeType,
    resourceType,
    currentProperties: properties,
    desiredProperties: properties,
    propertyChanges: replacing.map((path) => ({
      path,
      oldValue: 'a',
      newValue: properties[path] ?? 'b',
      requiresReplacement: true,
    })),
  }) as ResourceChange;

interface Case {
  resources: Record<string, object>;
  changes: ResourceChange[];
  state?: Record<string, ResourceState>;
  unroutable?: string;
  crossStack?: boolean;
}

async function judge({ resources, changes, state = {}, unroutable, crossStack }: Case) {
  const uncertain = new Set<string>();
  const reasons = await deployRefusalWarnings(
    new Map(changes.map((c) => [c.logicalId, c])),
    state,
    {
      template: { Resources: resources } as unknown as CloudFormationTemplate,
      ccRouteUnavailableReason: unroutable === undefined ? undefined : () => unroutable,
      conditionSettled: (name) => name !== 'Gate',
      stackRegion: 'us-east-1',
      uncertain,
      unsettledConditions: new Set(['Gate']),
      ...(crossStack && {
        resolveForRedactedReads: (_node: unknown, reads: RedactedAttributeRead[]) => {
          reads.push({ kind: 'cross-stack', display: 'x' } as RedactedAttributeRead);
          return Promise.resolve('***');
        },
      }),
    }
  );
  expect(reasons).toHaveLength(1);
  return uncertain.has(reasons[0]!) ? 'uncertain' : 'certain';
}

const TABLE = 'AWS::DynamoDB::Table';
const tableCase = (extra: object, properties: object): Case => ({
  resources: {
    Gated: { Type: 'AWS::SQS::Queue', Condition: 'Gate' },
    T: { Type: TABLE, ...extra, Properties: properties },
  },
  changes: [change('T', TABLE, ['TableName'])],
  state: { T: record(TABLE) },
});

const SUBNET = 'AWS::EC2::Subnet';
const subnetCase = (value: unknown): Case => ({
  resources: { S: { Type: SUBNET, Properties: { OutpostArn: value } } },
  changes: [change('S', SUBNET, ['OutpostArn'], { OutpostArn: 'arn' })],
  state: {
    S: record(SUBNET, {
      properties: { OutpostArn: 'arn' },
      acceptedCreateOnlyDrops: ['OutpostArn'],
    }),
  },
});

const TOPIC = 'AWS::SNS::Topic';
const SUBSCRIPTION = 'AWS::SNS::Subscription';
const subscriptionCase = (parentReplacing: string[]): Case => ({
  resources: {
    F: { Type: TOPIC, UpdateReplacePolicy: 'Retain', Properties: {} },
    P: { Type: SUBSCRIPTION, Properties: { TopicArn: { Ref: 'F' }, Protocol: 'v' } },
  },
  changes: [
    change('F', TOPIC, parentReplacing),
    change('P', SUBSCRIPTION, ['Protocol'], { Protocol: 'v' }),
  ],
  state: {
    F: record(TOPIC),
    P: record(SUBSCRIPTION, {
      properties: { Protocol: 'v' },
      acceptedCreateOnlyDrops: ['Protocol'],
    }),
  },
});

const KEY_READ = { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] };
const SECRET = 'AWS::SecretsManager::Secret';
const credentialCase = (...conditions: Array<string | undefined>): Case => ({
  resources: {
    Key: { Type: 'AWS::IAM::AccessKey', Properties: {} },
    ...Object.fromEntries(
      conditions.map((Condition, i) => [
        `R${i}`,
        { Type: SECRET, ...(Condition && { Condition }), Properties: { SecretString: KEY_READ } },
      ])
    ),
  },
  changes: conditions.map((_, i) =>
    change(`R${i}`, SECRET, [], { SecretString: KEY_READ }, 'CREATE')
  ),
  state: { Key: record('AWS::IAM::AccessKey', { attributes: { SecretAccessKey: '***' } }) },
});

const unroutableCase = (Condition?: string): Case => ({
  resources: {
    R: {
      Type: SUBNET,
      ...(Condition && { Condition }),
      Properties: { OutpostArn: 'arn' },
    },
  },
  changes: [],
  unroutable: 'no route',
});

describe('which refusals a deploy without flags is certain to make', () => {
  it.each<[string, Case, 'certain' | 'uncertain']>([
    ['a stateful replacement', tableCase({}, { TableName: 'b' }), 'certain'],
    ['one on the condition', tableCase({ Condition: 'Gate' }, { TableName: 'b' }), 'uncertain'],
    ['one whose key reads the condition', tableCase({}, { TableName: ON_GATE }), 'uncertain'],
    [
      'one whose key reads a resource on the condition',
      tableCase({}, { TableName: { Ref: 'Gated' } }),
      'uncertain',
    ],
    [
      'one whose tags alone read the condition',
      tableCase({}, { TableName: 'b', Tags: [{ Key: 'k', Value: ON_GATE }] }),
      'certain',
    ],
    ['an unwritten create-only key', subnetCase('arn'), 'certain'],
    ['one read from the condition', subnetCase(ON_GATE), 'uncertain'],
    ['one of a child whose parent stays', subscriptionCase([]), 'certain'],
    ['one of a child whose parent is replaced', subscriptionCase(['TopicName']), 'uncertain'],
    ['a credential read', credentialCase(undefined), 'certain'],
    ['one on the condition', credentialCase('Gate'), 'uncertain'],
    ['one of two readers on the condition', credentialCase('Gate', undefined), 'certain'],
    ['a property with no route', unroutableCase(), 'certain'],
    ['one on the condition', unroutableCase('Gate'), 'uncertain'],
    [
      'a masked cross-stack read',
      {
        resources: { R: { Type: SECRET, Properties: { SecretString: { 'Fn::ImportValue': 'e' } } } },
        changes: [
          change('R', SECRET, [], { SecretString: { 'Fn::ImportValue': 'e' } }, 'CREATE'),
        ],
        crossStack: true,
      },
      'uncertain',
    ],
  ])('%s: %#', async (_what, input, expected) => {
    expect(await judge(input)).toBe(expected);
  });
});
