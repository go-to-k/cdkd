import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const sent = vi.hoisted(() => [] as { name: string; input: Record<string, unknown> }[]);
const answer = vi.hoisted(() => ({ of: (_: string, __: Record<string, unknown>): unknown => ({}) }));
const fakeClient = vi.hoisted(() => () => ({
  send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
    const name = command.constructor.name;
    sent.push({ name, input: command.input });
    return answer.of(name, command.input);
  },
  config: { region: () => Promise.resolve('us-east-1') },
}));

vi.mock('@aws-sdk/client-rds', async (orig) => ({
  ...(await orig<object>()),
  RDSClient: vi.fn(fakeClient),
}));
vi.mock('@aws-sdk/client-docdb', async (orig) => ({
  ...(await orig<object>()),
  DocDBClient: vi.fn(fakeClient),
}));
vi.mock('@aws-sdk/client-neptune', async (orig) => ({
  ...(await orig<object>()),
  NeptuneClient: vi.fn(fakeClient),
}));
vi.mock('@aws-sdk/client-elasticache', async (orig) => ({
  ...(await orig<object>()),
  ElastiCacheClient: vi.fn(fakeClient),
}));

import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { loadProviderClasses, registerAllProviders } from '../../../src/provisioning/register-providers.js';
import { explicitNamePropertyFor, withStackScope } from '../../../src/provisioning/resource-name.js';
import { LOWER_CASE_NAME_TYPES, storedName } from '../../../src/provisioning/stored-name.js';
import { CASE_INSENSITIVE_NAME_TYPES } from '../../../src/deployment/replacement-name-holder/name-keys.js';

const DECLARED = 'MyService-Db';
const STORED = 'myservice-db';
const SUBNETS = ['subnet-1', 'subnet-2'];
const LOGIN = { MasterUsername: 'adm', MasterUserPassword: 'made-up-9987' };

/** What each type's create needs besides its name. */
const REST: Record<string, Record<string, unknown>> = {
  'AWS::DocDB::DBCluster': LOGIN,
  'AWS::DocDB::DBInstance': { DBClusterIdentifier: 'c', DBInstanceClass: 'db.t4g.medium' },
  'AWS::DocDB::DBSubnetGroup': { DBSubnetGroupDescription: 'd', SubnetIds: SUBNETS },
  'AWS::ElastiCache::CacheCluster': {
    Engine: 'redis',
    CacheNodeType: 'cache.t4g.micro',
    NumCacheNodes: 1,
  },
  'AWS::ElastiCache::SubnetGroup': { Description: 'd', SubnetIds: SUBNETS },
  'AWS::Neptune::DBCluster': {},
  'AWS::Neptune::DBInstance': { DBClusterIdentifier: 'c', DBInstanceClass: 'db.t4g.medium' },
  'AWS::Neptune::DBSubnetGroup': { DBSubnetGroupDescription: 'd', SubnetIds: SUBNETS },
  'AWS::RDS::DBCluster': { Engine: 'aurora-postgresql', ...LOGIN },
  'AWS::RDS::DBInstance': {
    Engine: 'postgres',
    DBInstanceClass: 'db.t4g.micro',
    AllocatedStorage: '20',
    ...LOGIN,
  },
  'AWS::RDS::DBProxy': {
    EngineFamily: 'POSTGRESQL',
    RoleArn: 'arn:aws:iam::123456789012:role/r',
    VpcSubnetIds: SUBNETS,
    Auth: [{ AuthScheme: 'SECRETS', SecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:s' }],
  },
  'AWS::RDS::DBProxyEndpoint': { DBProxyName: 'p', VpcSubnetIds: SUBNETS },
  'AWS::RDS::DBSubnetGroup': { DBSubnetGroupDescription: 'd', SubnetIds: SUBNETS },
};

/** AWS as measured: it finds a name in any case and answers with the lower-case one. */
function described(input: Record<string, unknown>): Record<string, unknown> {
  const named = Object.values(input).find(
    (value) => typeof value === 'string' && value.toLowerCase() === STORED
  ) as string | undefined;
  const id = (named ?? STORED).toLowerCase();
  const status = { Status: 'available', Endpoint: `${id}.example.com` };
  const arn = `arn:aws:rds:us-east-1:123456789012:x:${id}`;
  const cluster = { DBClusterIdentifier: id, DBClusterArn: arn, ...status };
  const instance = {
    DBInstanceIdentifier: id,
    DBInstanceArn: arn,
    DBInstanceStatus: 'available',
    Endpoint: { Address: `${id}.example.com`, Port: 1 },
  };
  const group = { DBSubnetGroupName: id, DBSubnetGroupArn: arn };
  const cacheGroup = { CacheSubnetGroupName: id, ARN: arn };
  const cache = {
    CacheClusterId: id,
    CacheClusterStatus: 'available',
    ARN: arn,
    CacheNodes: [{ Endpoint: { Address: `${id}.example.com`, Port: 1 } }],
  };
  const proxy = { DBProxyName: id, DBProxyArn: arn, VpcId: 'vpc-1', ...status };
  const endpoint = { DBProxyEndpointName: id, DBProxyEndpointArn: arn, VpcId: 'vpc-1', ...status };
  return {
    DBCluster: cluster,
    DBClusters: [cluster],
    DBInstance: instance,
    DBInstances: [instance],
    DBSubnetGroup: group,
    DBSubnetGroups: [group],
    CacheSubnetGroup: cacheGroup,
    CacheSubnetGroups: [cacheGroup],
    CacheCluster: cache,
    CacheClusters: [cache],
    DBProxy: proxy,
    DBProxies: [proxy],
    DBProxyEndpoint: endpoint,
    DBProxyEndpoints: [endpoint],
    TagList: [],
  };
}

const scoped = <T>(stackName: string, fn: () => Promise<T>): Promise<T> =>
  withStackScope({ stackName, stackInstanceId: undefined, nameGenerations: undefined }, fn);

const classes = await loadProviderClasses();

function providerFor(type: string) {
  const registry = new ProviderRegistry();
  registerAllProviders(registry, classes);
  return registry.getProvider(type);
}

beforeEach(() => {
  sent.length = 0;
  answer.of = (_, input) => described(input);
});

describe('a name AWS stores in lower case (#9987)', () => {
  it('has a case here for every such type', () => {
    expect(Object.keys(REST).sort()).toEqual([...LOWER_CASE_NAME_TYPES].sort());
  });

  // A type whose names fold keeps the declared case only where AWS returns it, as IAM does, or
  // where Cloud Control returns the stored id.
  it('covers every type whose names fold, but the ones AWS returns as declared', () => {
    const rest = [...CASE_INSENSITIVE_NAME_TYPES].filter((t) => !LOWER_CASE_NAME_TYPES.has(t));
    expect(rest.sort()).toEqual([
      'AWS::ElastiCache::ReplicationGroup',
      'AWS::ElastiCache::ServerlessCache',
      'AWS::IAM::Group',
      'AWS::IAM::InstanceProfile',
      'AWS::IAM::ManagedPolicy',
      'AWS::IAM::Role',
      'AWS::IAM::User',
    ]);
    expect([...LOWER_CASE_NAME_TYPES].filter((t) => !CASE_INSENSITIVE_NAME_TYPES.has(t))).toEqual([]);
  });

  it.each([...LOWER_CASE_NAME_TYPES])('%s: create records the stored name', async (type) => {
    const property = explicitNamePropertyFor(type)!;
    const result = await scoped('S', () =>
      providerFor(type).create('Logical', type, { ...REST[type], [property]: DECLARED })
    );
    expect(result.physicalId).toBe(STORED);
    expect(JSON.stringify(result.attributes ?? {})).not.toContain(DECLARED);
    expect(JSON.stringify(sent)).toContain(STORED);
  });

  it.each([...LOWER_CASE_NAME_TYPES])('%s: a generated name is lower-case too', async (type) => {
    const result = await scoped('MixedCaseStack', () =>
      providerFor(type).create('Logical', type, { ...REST[type] })
    );
    expect(result.physicalId).toMatch(/^mixedcasestack/);
    expect(result.physicalId).toBe(result.physicalId.toLowerCase());
  });

  it.each([...LOWER_CASE_NAME_TYPES])('%s: import by name records the stored name', async (type) => {
    const property = explicitNamePropertyFor(type)!;
    const result = await providerFor(type).import!({
      logicalId: 'Logical',
      resourceType: type,
      stackName: 'S',
      region: 'us-east-1',
      properties: { ...REST[type], [property]: DECLARED },
    });
    expect(result?.physicalId).toBe(STORED);
  });

  // Orphan adoption and the attribute healer compare the answer with the id they asked about.
  it.each([...LOWER_CASE_NAME_TYPES])('%s: import answers for a recorded id as spelled', async (type) => {
    const result = await providerFor(type).import!({
      logicalId: 'Logical',
      resourceType: type,
      stackName: 'S',
      region: 'us-east-1',
      properties: { ...REST[type] },
      knownPhysicalId: DECLARED,
    });
    expect(result?.physicalId).toBe(DECLARED);
  });

  it('leaves other types alone', () => {
    expect(storedName('AWS::IAM::Role', 'MyRole')).toBe('MyRole');
    expect(storedName('AWS::SQS::Queue', 'MyQueue')).toBe('MyQueue');
  });
});
