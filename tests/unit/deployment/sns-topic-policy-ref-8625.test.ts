/**
 * go-to-k/cdkd#8625: an `AWS::SNS::TopicPolicy`'s `Ref` and `Fn::GetAtt Id`
 * are ONE topic ARN, the last one `Topics` listed at create, kept across
 * updates (measured against CloudFormation: `[b, a]` -> a, `[c, z, m]` -> m, and
 * adding a topic later left it unchanged), while cdkd's physical id joins every
 * topic it wrote with `,`. The provider records the value as the `Id`
 * attribute; a record written before #8625 holds none and serves the last
 * segment of its physical id.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sns: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

import {
  IntrinsicFunctionResolver,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  cfnRefValueFromPhysicalId,
  refStateLookupFromResource,
} from '../../../src/deployment/intrinsic-resolver/ref-values.js';
import { findAffectedExports } from '../../../src/deployment/export-change-guard.js';
import { servableRecordedAttribute } from '../../../src/analyzer/orphan-rewriter/recorded-attributes.js';
import { SNSTopicPolicyProvider } from '../../../src/provisioning/providers/sns-topic-policy-provider.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

const TYPE = 'AWS::SNS::TopicPolicy';
const A = 'arn:aws:sns:us-east-1:123456789012:t-a';
const B = 'arn:aws:sns:us-east-1:123456789012:t-b';
const C = 'arn:aws:sns:us-east-1:123456789012:t-c';
const DOC = {
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Principal: { Service: 'events.amazonaws.com' }, Action: 'sns:Publish', Resource: '*' }],
};

function record(physicalId: string, attributes?: Record<string, unknown>): ResourceState {
  return {
    physicalId,
    resourceType: TYPE,
    properties: { Topics: physicalId.split(','), PolicyDocument: DOC },
    ...(attributes !== undefined && { attributes }),
    dependencies: [],
    provisionedBy: 'sdk',
  } as ResourceState;
}

function resolve(value: unknown, resource: ResourceState): Promise<unknown> {
  return new IntrinsicFunctionResolver('us-east-1').resolve(value, {
    template: { Resources: { P: { Type: TYPE, Properties: resource.properties } } },
    resources: { P: resource },
  });
}

const READERS: Array<[string, unknown]> = [
  ['Ref', { Ref: 'P' }],
  ['GetAtt Id', { 'Fn::GetAtt': ['P', 'Id'] }],
  ['GetAtt string form', { 'Fn::GetAtt': 'P.Id' }],
];

describe('the provider records the CloudFormation Id', () => {
  let provider: SNSTopicPolicyProvider;
  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockResolvedValue({});
    provider = new SNSTopicPolicyProvider();
  });

  it('create: the last listed topic, with every topic in the physical id', async () => {
    const result = await provider.create('P', TYPE, { Topics: [B, A], PolicyDocument: DOC });
    expect(result).toEqual({ physicalId: `${B},${A}`, attributes: { Id: A } });
  });

  it('create: one topic is its own Id', async () => {
    const result = await provider.create('P', TYPE, { Topics: [C], PolicyDocument: DOC });
    expect(result).toEqual({ physicalId: C, attributes: { Id: C } });
  });

  it('update: keeps the recorded Id although the list (and physical id) changes', async () => {
    const result = await provider.update(
      'P',
      `${B},${A}`,
      TYPE,
      { Topics: [C, B], PolicyDocument: DOC },
      { Topics: [B, A], PolicyDocument: DOC },
      { recordedAttributes: { Id: A } }
    );
    expect(result.physicalId).toBe(`${C},${B}`);
    expect(result.attributes).toEqual({ Id: A });
  });

  it('update: a record written before #8625 takes the last segment of the id it held', async () => {
    const result = await provider.update(
      'P',
      `${B},${A}`,
      TYPE,
      { Topics: [B, A, C], PolicyDocument: DOC },
      { Topics: [B, A], PolicyDocument: DOC },
      {}
    );
    expect(result.attributes).toEqual({ Id: A });
  });

  it('import: a CloudFormation id (one topic ARN) is the Id; a joined one its last topic', async () => {
    const base = { logicalId: 'P', resourceType: TYPE, stackName: 'S', region: 'us-east-1' };
    await expect(
      provider.import({ ...base, knownPhysicalId: A, properties: { Topics: [B, A], PolicyDocument: DOC } })
    ).resolves.toEqual({ physicalId: A, attributes: { Id: A } });
    await expect(
      provider.import({ ...base, properties: { Topics: [B, C], PolicyDocument: DOC } })
    ).resolves.toEqual({ physicalId: `${B},${C}`, attributes: { Id: C } });
  });
});

describe('readers of Ref and GetAtt Id', () => {
  beforeEach(() => resetAccountInfoCache());

  it.each(READERS)('%s serves the recorded Id', async (_name, value) => {
    await expect(resolve(value, record(`${C},${B}`, { Id: A }))).resolves.toBe(A);
  });

  it.each(READERS)('%s on a pre-#8625 record serves the last segment', async (_name, value) => {
    await expect(resolve(value, record(`${B},${A}`))).resolves.toBe(A);
  });

  it.each(READERS)('%s on a one-topic record is unchanged (the topic ARN)', async (_name, value) => {
    await expect(resolve(value, record(C))).resolves.toBe(C);
  });

  it('Fn::Sub reads the same value', async () => {
    await expect(resolve({ 'Fn::Sub': '${P}/${P.Id}' }, record(`${B},${A}`))).resolves.toBe(
      `${A}/${A}`
    );
  });

  it('state-lookup readers (orphan rewriter, import siblings, cdk-local) get the same value', () => {
    expect(cfnRefValueFromPhysicalId(TYPE, `${C},${B}`, refStateLookupFromResource(record(`${C},${B}`, { Id: A })))).toBe(A);
    expect(cfnRefValueFromPhysicalId(TYPE, `${B},${A}`)).toBe(A);
    expect(servableRecordedAttribute(record(`${C},${B}`, { Id: A }), 'Id')).toEqual({
      served: true,
      value: A,
    });
  });
});

describe('an export of the Ref published by a cdkd before #8625', () => {
  const EXPORT = 'Producer:PolicyRef';
  const LEGACY = record(`${B},${A}`);
  const state = (resource: ResourceState): StackState =>
    ({
      version: STATE_SCHEMA_VERSION_CURRENT,
      stackName: 'Producer',
      region: 'us-east-1',
      resources: { P: resource },
      outputs: { PolicyRef: `${B},${A}`, [EXPORT]: `${B},${A}` },
      exportNames: [EXPORT],
      lastModified: 0,
    }) as StackState;

  it.each([
    ['Ref', { Ref: 'P' }],
    ['GetAtt Id', { 'Fn::GetAtt': ['P', 'Id'] }],
  ])('moving to one topic ARN (%s) is a respelling, not a change', async (_name, value) => {
    const affected = await findAffectedExports({
      template: {
        Resources: { P: { Type: TYPE, Properties: LEGACY.properties } },
        Outputs: { PolicyRef: { Value: value, Export: { Name: EXPORT } } },
      },
      conditions: {},
      changes: new Map(),
      currentState: state(LEGACY),
      resolve: (v) => resolve(v, LEGACY),
      replaces: () => false,
    });
    expect(affected).toEqual([]);
  });

  it('a value that moved for another reason is still a change', async () => {
    const affected = await findAffectedExports({
      template: {
        Resources: { P: { Type: TYPE, Properties: LEGACY.properties } },
        Outputs: { PolicyRef: { Value: { 'Fn::Sub': 'x-${P}' }, Export: { Name: EXPORT } } },
      },
      conditions: {},
      changes: new Map(),
      currentState: state(LEGACY),
      resolve: (v) => resolve(v, LEGACY),
      replaces: () => false,
    });
    expect(affected).toEqual([{ exportName: EXPORT, reason: 'changed' }]);
  });
});
