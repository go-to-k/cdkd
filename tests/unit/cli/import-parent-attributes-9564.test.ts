import { describe, expect, it } from 'vite-plus/test';
import { substituteParentAttributes } from '../../../src/cli/commands/import/parent-attributes.js';
import { inRefOrder } from '../../../src/cli/commands/import/sibling-refs.js';
import type { ImportRow } from '../../../src/cli/commands/import/types.js';
import { SDK_PHYSICAL_ID_CLASSES } from '../../../src/deployment/physical-id-classes.js';
import { PRIMARY_IDENTIFIER_SNAPSHOT } from '../../../src/provisioning/primary-identifier-snapshot.generated.js';

const row = (over: Partial<ImportRow>): ImportRow => ({
  logicalId: 'P',
  resourceType: 'AWS::EC2::RouteTable',
  outcome: 'imported',
  physicalId: 'rtb-1',
  provisionedBy: 'sdk',
  ...over,
});
const getAtt = (attribute: string) => ({ 'Fn::GetAtt': ['P', attribute] });
const ask = (parent: Partial<ImportRow>, attribute: string) =>
  substituteParentAttributes(getAtt(attribute), new Map([['P', row(parent)]]));

const QUEUE = 'https://sqs.us-east-1.amazonaws.com/123456789012/q';
const TOPIC = 'arn:aws:sns:us-east-1:123456789012:t';

describe('a Fn::GetAtt of a resource imported in this run (#9564)', () => {
  it.each([
    ['the minted id', {}, 'RouteTableId', 'rtb-1'],
    ['a queue URL', { resourceType: 'AWS::SQS::Queue', physicalId: QUEUE }, 'QueueUrl', QUEUE],
    ['a topic ARN', { resourceType: 'AWS::SNS::Topic', physicalId: TOPIC }, 'TopicArn', TOPIC],
    [
      'the Cloud Control identifier',
      { resourceType: 'AWS::AppConfig::Application', physicalId: 'app1', provisionedBy: 'cc-api' },
      'ApplicationId',
      'app1',
    ],
    [
      'an attribute the import read',
      { resourceType: 'AWS::Kinesis::Stream', physicalId: 's', attributes: { Arn: TOPIC } },
      'Arn',
      TOPIC,
    ],
    [
      'a writable attribute that is the id',
      { resourceType: 'AWS::Events::EventBus', physicalId: 'bus', attributes: { Name: 'bus' } },
      'Name',
      'bus',
    ],
    [
      'a read-only attribute that equals the id',
      { resourceType: 'AWS::CodeCommit::Repository', physicalId: 'repo', attributes: { Name: 'repo' } },
      'Name',
      'repo',
    ],
  ] as const)('is %s', async (_what, parent, attribute, value) => {
    expect(await ask(parent, attribute)).toBe(value);
  });

  it.each([
    ['another attribute', {}, 'VpcId'],
    ['the ARN of a queue known by its URL', { resourceType: 'AWS::SQS::Queue', physicalId: QUEUE }, 'Arn'],
    [
      'a repository recorded by its name',
      { resourceType: 'AWS::CodeCommit::Repository', physicalId: 'repo' },
      'RepositoryId',
    ],
    [
      'an id cdkd builds from several fields',
      { resourceType: 'AWS::AppConfig::Environment', physicalId: 'app1|env1' },
      'EnvironmentId',
    ],
    [
      'an identifier with several fields',
      { resourceType: 'AWS::Route53::KeySigningKey', physicalId: 'Z1|k', provisionedBy: 'cc-api' },
      'HostedZoneId',
    ],
    [
      'an API recorded by its id, asked for its ARN',
      { resourceType: 'AWS::AppSync::GraphQLApi', physicalId: 'abc' },
      'Arn',
    ],
    [
      'an ARN given for a type whose attribute is an id',
      { resourceType: 'AWS::KMS::Key', physicalId: 'arn:aws:kms:us-east-1:123456789012:key/k' },
      'KeyId',
    ],
    ['a type Cloud Control and cdkd do not know', { resourceType: 'Custom::X' }, 'Id'],
    ['a parent that failed', { outcome: 'failed', provisionedBy: 'cc-api' }, 'RouteTableId'],
    ['a parent that was not found', { outcome: 'skipped-not-found' }, 'RouteTableId'],
    ['an id that holds a secret', { physicalIdShown: 'rtb-***' }, 'RouteTableId'],
    ['an id read from a secret', { idFromSecret: true }, 'RouteTableId'],
    ['a nested stack output', { resourceType: 'AWS::CloudFormation::Stack' }, 'Outputs.Id'],
    [
      'a secret attribute',
      { resourceType: 'AWS::AppSync::ApiKey', physicalId: 'a|k', attributes: { ApiKey: 'da2-x' } },
      'ApiKey',
    ],
    [
      'a masked attribute',
      { resourceType: 'AWS::Kinesis::Stream', physicalId: 's', attributes: { Arn: 'arn:aws:kinesis:us-east-1:***:stream/s' } },
      'Arn',
    ],
    [
      'an attribute that is a dynamic reference',
      {
        resourceType: 'AWS::Kinesis::Stream',
        physicalId: 's',
        attributes: { Arn: '{{resolve:secretsmanager:s}}' },
      },
      'Arn',
    ],
    [
      'a writable attribute that differs from the id',
      { resourceType: 'AWS::Events::EventBus', physicalId: 'bus', attributes: { Name: 'other' } },
      'Name',
    ],
    [
      'an attribute read as something other than text',
      { attributes: { RouteTableId: { a: 1 } as never } },
      'RouteTableId',
    ],
  ] as const)('is left as written for %s', async (_what, parent, attribute) => {
    expect(await ask(parent as Partial<ImportRow>, attribute)).toEqual(getAtt(attribute));
  });

  // AWS answers a lookup by an alias or a shortened ARN too, and most imports record what was typed.
  it.each([
    ['AWS::KMS::Key', 'alias/orders', 'KeyId', {}],
    ['AWS::KMS::Key', 'alias/orders', 'KeyId', { KeyId: 'alias/orders' }],
    ['AWS::Events::EventBus', 'bus', 'Name', { Name: 'bus' }],
    ['AWS::StepFunctions::StateMachine', 'arn:aws:states:us-east-1:123456789012:stateMachine:s', 'Arn', {}],
    ['AWS::SQS::Queue', 'https://queue.amazonaws.com/123456789012/q', 'QueueUrl', {}],
  ])('is left as written for %s %s typed by the user, not from CloudFormation', async (resourceType, physicalId, attribute, attributes) => {
    const parent = { resourceType, physicalId, attributes };
    expect(await ask({ ...parent, idFromUser: true }, attribute)).toEqual(getAtt(attribute));
    expect(await ask(parent, attribute)).toBe(physicalId);
  });

  it.each([
    ['AWS::EC2::VPC', 'vpc-0123456789abcdef0', 'VpcId'],
    ['AWS::EC2::VPC', 'vpc-01234567', 'VpcId'],
    ['AWS::KMS::Key', '01234567-89ab-cdef-0123-456789abcdef', 'KeyId'],
    ['AWS::KMS::Key', `mrk-${'0a'.repeat(16)}`, 'KeyId'],
    ['AWS::EMR::Cluster', 'j-2AXXXXXXGAPLF', 'Id'],
    ['AWS::Route53::HostedZone', 'Z0123456789ABC', 'Id'],
    ['AWS::SQS::Queue', QUEUE, 'QueueUrl'],
    ['AWS::SNS::Topic', TOPIC, 'TopicArn'],
  ])('is the id of %s typed as %s, which has one spelling', async (resourceType, physicalId, attribute) => {
    expect(await ask({ resourceType, physicalId, idFromUser: true }, attribute)).toBe(physicalId);
  });

  it('is what AWS answered for an id the user typed', async () => {
    const typed = { physicalId: 'app1', idFromUser: true } as const;
    const read = { resourceType: 'AWS::Kinesis::Stream', attributes: { Arn: TOPIC } };
    expect(await ask({ ...typed, ...read }, 'Arn')).toBe(TOPIC);
    const app = { ...typed, resourceType: 'AWS::AppConfig::Application', provisionedBy: 'cc-api' } as const;
    expect(await ask({ ...app, attributes: { ApplicationId: 'app1' } }, 'ApplicationId')).toBe('app1');
    expect(await ask(app, 'ApplicationId')).toEqual(getAtt('ApplicationId'));
  });

  it('is left for a resource this run did not import', async () => {
    expect(await substituteParentAttributes(getAtt('Id'), new Map())).toEqual(getAtt('Id'));
    expect(
      await substituteParentAttributes(getAtt('RouteTableId'), new Map([['Q', row({})]]))
    ).toEqual(getAtt('RouteTableId'));
  });

  it('is replaced inside lists, Fn::Join and the variables of Fn::Sub, but not in Fn::Sub text', async () => {
    const parents = new Map([['P', row({})]]);
    const ref = getAtt('RouteTableId');
    expect(
      await substituteParentAttributes(
        {
          List: [ref, 'x'],
          Text: 'P.RouteTableId',
          Dotted: { 'Fn::GetAtt': 'P.RouteTableId' },
          Join: { 'Fn::Join': ['-', ['a', ref]] },
          Sub: { 'Fn::Sub': ['${V}-${P.RouteTableId}', { V: ref }] },
          Malformed: { 'Fn::GetAtt': ['P', 'RouteTableId', 'x'] },
          Dynamic: { 'Fn::GetAtt': ['P', { Ref: 'A' }] },
        },
        parents
      )
    ).toEqual({
      List: ['rtb-1', 'x'],
      Text: 'P.RouteTableId',
      Dotted: 'rtb-1',
      Join: { 'Fn::Join': ['-', ['a', 'rtb-1']] },
      Sub: { 'Fn::Sub': ['${V}-${P.RouteTableId}', { V: 'rtb-1' }] },
      Malformed: { 'Fn::GetAtt': ['P', 'RouteTableId', 'x'] },
      Dynamic: { 'Fn::GetAtt': ['P', { Ref: 'A' }] },
    });
  });

  // An id cdkd builds itself is not what the identifier attribute gives.
  it('never takes the id of a type whose id cdkd builds', async () => {
    const built = SDK_PHYSICAL_ID_CLASSES.filter(
      ([, idClass]) => idClass !== 'minted' && idClass !== 'name'
    );
    expect(built.length).toBeGreaterThan(20);
    for (const [resourceType] of built) {
      const attribute = PRIMARY_IDENTIFIER_SNAPSHOT.get(resourceType)?.[0]?.split('/')[2] ?? 'Id';
      expect(await ask({ resourceType, physicalId: 'x|y' }, attribute)).toEqual(getAtt(attribute));
    }
  });

  it.each([[['P', 'Id']], ['P.Id']])('puts the resource named by %j first', (reference) => {
    const entry = (logicalId: string, Properties: object) => ({
      logicalId,
      resource: { Type: 'T', Properties: Properties as Record<string, unknown> },
    });
    const order = inRefOrder([entry('Child', { X: [{ 'Fn::GetAtt': reference }] }), entry('P', {})]);
    expect(order.map((r) => r.logicalId)).toEqual(['P', 'Child']);
  });
});
