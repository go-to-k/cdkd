/**
 * go-to-k/cdkd#10023: a declared empty value and a read that leaves it out are one value on every
 * type, on every path that compares them: no snapshot, a snapshot an older cdkd seeded with the
 * declared value, and the snapshot taken after a fix-forward. A key of a map stays compared.
 */
import { describe, expect, it } from 'vite-plus/test';
import { calculateResourceDrift, equalModuloMask } from '../../../src/analyzer/drift-calculator.js';
import { DEFAULT_WHEN_BLANK, wholeComparedPaths } from '../../../src/analyzer/drift-aws-spellings.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { buildRevertNewProperties } from '../../../src/cli/commands/drift/revert-payload.js';
import { baselineHoldingExpected } from '../../../src/deployment/expected-baseline.js';
import { PROPERTY_SCALAR_TYPES } from '../../../src/provisioning/property-scalar-types.generated.js';
import { scalarTypeTreeFor, type ScalarTypeTree } from '../../../src/provisioning/schema-scalar-coerce.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;

async function paths(type: string, state: Bag, aws: Bag): Promise<string[][]> {
  const sentScalarTypes = await scalarTypeTreeFor(type);
  return [false, true].map((unionWalkObjects) =>
    calculateResourceDrift(state, aws, {
      resourceType: type,
      unionWalkObjects,
      declaredProperties: state,
      sentScalarTypes,
    }).map(({ path }) => path)
  );
}

/** The first text property of each nesting depth, and the first map of texts; lists are not entered. */
function samples(tree: ScalarTypeTree): { members: string[][]; map: string[] | undefined } {
  const members = new Map<number, string[]>();
  let map: string[] | undefined;
  const walk = (node: ScalarTypeTree, at: string[]): void => {
    for (const [key, child] of Object.entries(node)) {
      if (key === '[]') continue;
      if (key === '{}') {
        if (child === 's' && at.length > 0) map ??= at;
        continue;
      }
      const path = [...at, key];
      if (child === 's') {
        if (!members.has(path.length)) members.set(path.length, path);
      } else if (typeof child === 'object') walk(child, path);
    }
  };
  walk(tree, []);
  return { members: [...members.values()], map };
}

const nest = (path: readonly string[], leaf: Bag): Bag =>
  path.reduceRight<Bag>((inner, key) => ({ [key]: inner }), leaf);

describe('a declared empty value the read leaves out', () => {
  it('is no drift at a schema property of any type, and is at a key of a map', async () => {
    let checked = 0;
    let maps = 0;
    const wrong: string[] = [];
    for (const type of PROPERTY_SCALAR_TYPES.keys()) {
      const { members, map } = samples((await scalarTypeTreeFor(type))!);
      for (const path of members) {
        const parent = path.slice(0, -1);
        const key = path.at(-1)!;
        const absent = nest(parent, { Beside: 'x' });
        for (const empty of ['', []]) {
          const found = await paths(type, nest(parent, { Beside: 'x', [key]: empty }), absent);
          if (found.flat().length > 0) wrong.push(`${type} ${path.join('.')} reported`);
        }
        const held = await paths(type, nest(parent, { Beside: 'x', [key]: 'held' }), absent);
        if (held.some((list) => list.length === 0)) wrong.push(`${type} ${path.join('.')} hidden`);
        checked++;
      }
      if (map !== undefined) {
        const found = await paths(type, nest(map, { KEY: '', B: 'x' }), nest(map, { B: 'x' }));
        if (found.some((list) => list.length === 0)) wrong.push(`${type} ${map.join('.')} map`);
        maps++;
      }
    }
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(1500);
    expect(maps).toBeGreaterThan(50);
  }, 60_000);

  it('is no drift in a list element either, unless the element differs', async () => {
    const type = 'AWS::EC2::SecurityGroup';
    const rule = { IpProtocol: 'tcp', FromPort: 1, ToPort: 1, CidrIp: '10.0.0.0/8' };
    const declared = { SecurityGroupIngress: [{ ...rule, Description: '' }] };
    expect(await paths(type, declared, { SecurityGroupIngress: [rule] })).toEqual([[], []]);
    const changed = { SecurityGroupIngress: [{ ...rule, CidrIp: '0.0.0.0/0' }] };
    for (const found of await paths(type, declared, changed)) expect(found).not.toEqual([]);
  });

  it('pairs the elements of an unordered list whose empty member the read leaves out', async () => {
    const type = 'AWS::EC2::SecurityGroup';
    const rule = (FromPort: number, extra: Bag = {}) => ({ IpProtocol: 'tcp', FromPort, ToPort: FromPort, CidrIp: '10.0.0.0/8', ...extra });
    const declared = { SecurityGroupIngress: [rule(443, { Description: 'a' }), rule(80, { Description: '' })] };
    const read = { SecurityGroupIngress: [rule(443, { Description: 'a' }), rule(80)] };
    expect(await paths(type, declared, read)).toEqual([[], []]);
  });

  it('reports the list as it was sent, its empty member included', async () => {
    const resourceType = 'AWS::IAM::User';
    const sent = { Tags: [{ Key: 'a', Value: '' }] };
    const [drift] = calculateResourceDrift(sent, { Tags: [{ Key: 'a', Value: 'x' }] }, {
      resourceType,
      unionWalkObjects: true,
      sentScalarTypes: await scalarTypeTreeFor(resourceType),
    });
    expect(drift?.stateValue).toEqual(sent.Tags);
  });

  it('keeps a masked list in the form that equals the read but for its masks', async () => {
    const resourceType = 'AWS::ECS::TaskDefinition';
    const environment = (Value: string) => [{ Name: 'P', Value }];
    const sent = { ContainerDefinitions: [{ Name: 'c', User: '', Environment: environment('***') }] };
    const read = { ContainerDefinitions: [{ Name: 'c', Environment: environment('live') }] };
    const [drift] = calculateResourceDrift(sent, read, {
      resourceType,
      unionWalkObjects: true,
      sentScalarTypes: await scalarTypeTreeFor(resourceType),
    });
    expect(drift?.path).toBe('ContainerDefinitions');
    expect(equalModuloMask(drift?.stateValue, drift?.awsValue, '***')).toBe(true);
  });

  it('reads the list of the read once, not once for each element sent', async () => {
    const resourceType = 'AWS::EC2::SecurityGroup';
    let reads = 0;
    const rule = (FromPort: number, extra: Bag) => ({ IpProtocol: 'tcp', FromPort, CidrIp: '10.0.0.0/8', ...extra });
    const aws = Array.from({ length: 200 }, (_, i) =>
      Object.defineProperty(rule(i, {}), 'Description', { enumerable: false, get: () => void reads++ })
    );
    const declared = Array.from({ length: 200 }, (_, i) => rule(i, { Description: '' }));
    calculateResourceDrift({ SecurityGroupIngress: declared }, { SecurityGroupIngress: aws }, {
      resourceType,
      sentScalarTypes: await scalarTypeTreeFor(resourceType),
    });
    expect(reads).toBeLessThan(2000);
  });

  it('reports an empty text only AWS holds in a list element, and a map key gone from one', async () => {
    const action = (RedirectConfig: Bag) => ({ DefaultActions: [{ Type: 'redirect', RedirectConfig }] });
    const listener = 'AWS::ElasticLoadBalancingV2::Listener';
    const found = await paths(listener, action({ StatusCode: 'HTTP_301' }), action({ StatusCode: 'HTTP_301', Query: '' }));
    for (const list of found) expect(list).not.toEqual([]);
    const input = (InputPathsMap: Bag) => ({ Targets: [{ Id: 't', InputTransformer: { InputTemplate: 'x', InputPathsMap } }] });
    const gone = await paths('AWS::Events::Rule', input({ a: '', b: 'x' }), input({ b: 'x' }));
    for (const list of gone) expect(list).not.toEqual([]);
  });

  it('reports every member put where an empty object was sent, and no default AWS fills in a block that was sent', async () => {
    const api = 'AWS::AppSync::GraphQLApi';
    const by = { EnvironmentVariables: { Version: '2008-10-17', Other: 'x' } };
    const all = ['EnvironmentVariables.Version', 'EnvironmentVariables.Other'];
    expect(await paths(api, { EnvironmentVariables: {} }, by)).toEqual([all, all]);
    const cluster = 'AWS::ECS::Cluster';
    const [againstTemplate] = await paths(
      cluster,
      { Configuration: { ExecuteCommandConfiguration: {} } },
      { Configuration: { ExecuteCommandConfiguration: { Logging: 'DEFAULT' } } }
    );
    expect(againstTemplate).toEqual([]);
  });

  it('keeps an empty object compared where no measured row names it', async () => {
    const type = 'AWS::S3::Bucket';
    const declared = { NotificationConfiguration: { EventBridgeConfiguration: {} } };
    const found = await paths(type, declared, { NotificationConfiguration: {} });
    for (const list of found) expect(list).not.toEqual([]);
  });
});

/** Written out, not read from the table, so a dropped row fails. */
const MEASURED: [type: string, declared: Bag, read: Bag][] = [
  ['AWS::AppSync::GraphQLApi', { Name: 'a', EnvironmentVariables: {}, LambdaAuthorizerConfig: {} }, { Name: 'a' }],
  ['AWS::ApiGateway::Stage', { StageName: 's', AccessLogSetting: {}, CanarySetting: {}, MethodSettings: [] }, { StageName: 's' }],
  ['AWS::ApiGatewayV2::Integration', { ApiId: 'a', Description: '', RequestParameters: {}, ResponseParameters: {} }, { ApiId: 'a' }],
  ['AWS::ApiGateway::Method', { Integration: { Type: 'MOCK', RequestParameters: {}, RequestTemplates: {}, IntegrationResponses: [] } }, { Integration: { Type: 'MOCK' } }],
  ['AWS::DynamoDB::GlobalTable', { TableName: 't', SSESpecification: { SSEEnabled: false }, TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: false } }, { TableName: 't' }],
  ['AWS::DynamoDB::Table', { TableName: 't', OnDemandThroughput: {}, SSESpecification: { SSEEnabled: false }, TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: false } }, { TableName: 't' }],
  ['AWS::ECR::Repository', { LifecyclePolicy: {} }, {}],
  ['AWS::ECS::Cluster', { Configuration: {} }, {}],
  ['AWS::ECS::TaskDefinition', { Family: 'f', RuntimePlatform: {} }, { Family: 'f' }],
  ['AWS::SNS::Subscription', { Protocol: 'sqs', FilterPolicy: {} }, { Protocol: 'sqs' }],
];

it.each(MEASURED)('%s: what AWS was measured to leave out is no drift', async (type, declared, read) => {
  expect(await paths(type, declared, read)).toEqual([[], []]);
});

describe('cdkd drift against a snapshot an older cdkd seeded', () => {
  const compare = (resourceType: string, properties: Bag, aws: Bag): Promise<string[]> =>
    computeDriftChanges({
      resource: { physicalId: 'id', resourceType, properties, observedProperties: properties, attributes: {}, dependencies: [] },
      logicalId: 'R',
      provider: { readCurrentState: async () => undefined } as unknown as ResourceProvider,
      comparisonBaseline: properties,
      aws,
      resolvePrincipalUniqueId: async () => undefined,
    } as Parameters<typeof computeDriftChanges>[0]).then((changes) => changes.map(({ path }) => path));

  it('takes a nested empty value left out as no drift', async () => {
    const declared = { EncryptionConfiguration: { EncryptionType: 'AES256', KmsKey: '' } };
    const read = { EncryptionConfiguration: { EncryptionType: 'AES256' } };
    expect(await compare('AWS::ECR::Repository', declared, read)).toEqual([]);
  });

  it('reports an environment variable that is gone', async () => {
    const declared = { Environment: { Variables: { BLANK: '', KEPT: 'x' } } };
    const read = { Environment: { Variables: { KEPT: 'x' } } };
    expect(await compare('AWS::Lambda::Function', declared, read)).toEqual(['Environment.Variables.BLANK']);
  });
});

it('without a snapshot, reports a variable gone whose secret reference resolves to an empty text', async () => {
  const properties = { Environment: { Variables: { S: '{{resolve:secretsmanager:s:SecretString:k}}', KEPT: 'x' } } };
  const changes = await computeDriftChanges({
    resource: { physicalId: 'id', resourceType: 'AWS::Lambda::Function', properties, attributes: {}, dependencies: [] },
    logicalId: 'R',
    provider: { readCurrentState: async () => undefined } as unknown as ResourceProvider,
    recordedBaseline: properties,
    comparisonBaseline: { Environment: { Variables: { S: '', KEPT: 'x' } } },
    aws: { Environment: { Variables: { KEPT: 'x' } } },
    resolvePrincipalUniqueId: async () => undefined,
  } as Parameters<typeof computeDriftChanges>[0]);
  expect(changes.map(({ path }) => path)).toEqual(['Environment.Variables.S']);
});

describe('a property sent blank that AWS fills with its default', () => {
  const READS: Record<string, { read: unknown; other: unknown }> = {
    'AWS::CodeBuild::Project.EncryptionKey': {
      read: 'arn:aws:kms:us-east-1:123456789012:alias/aws/s3',
      other: 'arn:aws:kms:us-east-1:123456789012:key/1',
    },
    'AWS::SSM::Parameter.Policies': { read: [], other: [{ PolicyText: '{}' }] },
  };
  const rows = Object.entries(DEFAULT_WHEN_BLANK).flatMap(([type, keys]) =>
    Object.entries(keys).map(([key, { sent }]) => ({ type, key, sent }))
  );

  it.each(rows)('$type $key', async ({ type, key, sent }) => {
    const { read, other } = READS[`${type}.${key}`]!;
    for (const blank of sent) {
      expect(await paths(type, { [key]: blank }, { [key]: read })).toEqual([[], []]);
      expect(await paths(type, { [key]: blank }, { [key]: other })).toEqual([[key], [key]]);
    }
    expect(await paths(type, { [key]: 'mine' }, { [key]: read })).toEqual([[key], [key]]);
  });
});

describe('the snapshot taken after a failed deploy is fixed forward', () => {
  const ROWS: [type: string, declared: Bag, read: Bag][] = [
    ['AWS::IAM::User', { Tags: [] }, {}],
    ['AWS::ECR::Repository', { LifecyclePolicy: {}, EncryptionConfiguration: { EncryptionType: 'AES256', KmsKey: '' } }, { EncryptionConfiguration: { EncryptionType: 'AES256' } }],
    ['AWS::Lambda::Function', { KmsKeyArn: '', FileSystemConfigs: [] }, {}],
    ['AWS::Route53::HostedZone', { Name: 'HuntFail.Example.net' }, { Name: 'huntfail.example.net.' }],
    ['AWS::EC2::NetworkAclEntry', { RuleAction: 'ALLOW' }, { RuleAction: 'allow' }],
    ['AWS::DynamoDB::Table', { SSESpecification: { SSEEnabled: false }, TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: false }, OnDemandThroughput: {} }, {}],
    ['AWS::ECS::Cluster', { ClusterSettings: [], Configuration: {} }, { ClusterSettings: [{ Name: 'containerInsights', Value: 'disabled' }] }],
    ['AWS::ApiGateway::Method', { Integration: { Type: 'MOCK', RequestParameters: {}, RequestTemplates: {}, IntegrationResponses: [] } }, { Integration: { Type: 'MOCK' } }],
    ['AWS::SSM::Parameter', { Policies: '' }, { Policies: [] }],
  ];
  const provider = {
    readCurrentState: async () => undefined,
    getDriftReadbackKeys: (type: string) => ROWS.filter(([t]) => t === type).flatMap(([, d]) => Object.keys(d)),
  } as unknown as ResourceProvider;

  it.each(ROWS)('%s keeps what AWS holds', async (resourceType, properties, read) => {
    const record: ResourceState = { physicalId: 'id', resourceType, properties, attributes: {}, dependencies: [] };
    const { baseline, seeded } = await baselineHoldingExpected({ logicalId: 'R', record, read, provider });
    expect(seeded).toEqual([]);
    expect(baseline).toEqual(read);
  });

  it('still keeps the declared value over a real difference', async () => {
    const properties = { FunctionName: 'f', KmsKeyArn: '' };
    const record: ResourceState = { physicalId: 'f', resourceType: 'AWS::Lambda::Function', properties, attributes: {}, dependencies: [] };
    const read = { FunctionName: 'f', KmsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/1' };
    const { baseline } = await baselineHoldingExpected({ logicalId: 'R', record, read, provider });
    expect(baseline['KmsKeyArn']).toBe('');
  });

  it('takes the 2008 Version put in a declared empty object as put there, not as an omitted default', async () => {
    const resourceType = 'AWS::SNS::Subscription';
    const properties = { Protocol: 'sqs', FilterPolicy: {} };
    const record: ResourceState = { physicalId: 's', resourceType, properties, attributes: {}, dependencies: [] };
    const read = { Protocol: 'sqs', FilterPolicy: { Version: '2008-10-17' } };
    const { baseline } = await baselineHoldingExpected({ logicalId: 'R', record, read, provider });
    expect(baseline['FilterPolicy']).toEqual({});
  });

  it('keeps the declared empty object over what was put there by hand, and the revert sends it', async () => {
    const resourceType = 'AWS::SNS::Subscription';
    const properties = { Protocol: 'sqs', FilterPolicy: {} };
    const record: ResourceState = { physicalId: 's', resourceType, properties, attributes: {}, dependencies: [] };
    const read = { Protocol: 'sqs', FilterPolicy: { kind: ['by-hand'] } };
    const { baseline } = await baselineHoldingExpected({ logicalId: 'R', record, read, provider });
    expect(baseline['FilterPolicy']).toEqual({});
    const changes = calculateResourceDrift(properties, read, { resourceType });
    expect(changes.map(({ path }) => path)).toEqual(['FilterPolicy.kind']);
    const sent = buildRevertNewProperties(changes, properties, read, {
      preserveUntemplated: true,
      verbatimKeys: wholeComparedPaths(resourceType, properties),
    });
    expect(sent['FilterPolicy']).toEqual({});
  });
});
