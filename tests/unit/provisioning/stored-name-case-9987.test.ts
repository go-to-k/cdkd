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
vi.mock('@aws-sdk/client-cloudcontrol', async (orig) => ({
  ...(await orig<object>()),
  CloudControlClient: vi.fn(fakeClient),
}));
vi.mock('@aws-sdk/client-cloudformation', async (orig) => ({
  ...(await orig<object>()),
  CloudFormationClient: vi.fn(fakeClient),
}));

import { PRIMARY_IDENTIFIER_SNAPSHOT } from '../../../src/provisioning/primary-identifier-snapshot.generated.js';
import { EmulatorRDSParameterGroupProvider } from '../../../src/provisioning/providers/rds-parameter-group-provider.js';
import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { loadProviderClasses, registerAllProviders } from '../../../src/provisioning/register-providers.js';
import { explicitNamePropertyFor, withStackScope } from '../../../src/provisioning/resource-name.js';
import { LOWER_CASE_NAME_TYPES, storedName } from '../../../src/provisioning/stored-name.js';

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

const SDK_TYPES = Object.keys(REST).sort();
const CC_TYPES = [...LOWER_CASE_NAME_TYPES].filter((type) => !SDK_TYPES.includes(type));
const SERVICES = /^AWS::(DAX|DMS|DocDB|ElastiCache|MemoryDB|Neptune|RDS|Redshift)::/;
const NOT_LOWER_CASED: Record<string, readonly string[]> = {
  'the service stores the declared case, and Cloud Control finds no lower-case one': [
    'AWS::DocDB::EventSubscription',
    'AWS::Neptune::EventSubscription',
    'AWS::RDS::EventSubscription',
    'AWS::Redshift::EventSubscription',
  ],
  'the service refuses upper case': [
    'AWS::MemoryDB::ACL',
    'AWS::MemoryDB::Cluster',
    'AWS::MemoryDB::ParameterGroup',
    'AWS::MemoryDB::SubnetGroup',
    'AWS::MemoryDB::User',
    'AWS::Redshift::Cluster',
  ],
  'not measured: it needs an account-wide role': ['AWS::DMS::ReplicationSubnetGroup'],
  'not measured': [
    'AWS::DMS::EventSubscription',
    'AWS::ElastiCache::User',
    'AWS::ElastiCache::UserGroup',
    'AWS::Neptune::GlobalCluster',
    'AWS::RDS::DBShardGroup',
    'AWS::Redshift::EndpointAccess',
    'AWS::Redshift::ScheduledAction',
  ],
};
const nameOf = (type: string): string =>
  PRIMARY_IDENTIFIER_SNAPSHOT.get(type)![0]!.slice('/properties/'.length);

/** Cloud Control as measured: its create event echoes the declared case, a read does not. */
function cloudControl(type: string, name: string, identifier: string): unknown {
  const model = (id: string): string => JSON.stringify({ [nameOf(type)]: id, Description: 'd' });
  if (name === 'CreateResourceCommand') return { ProgressEvent: { RequestToken: 'token' } };
  if (name === 'GetResourceRequestStatusCommand') {
    return {
      ProgressEvent: {
        OperationStatus: 'SUCCESS',
        Operation: 'CREATE',
        Identifier: identifier,
        ResourceModel: model(identifier),
      },
    };
  }
  if (name === 'GetResourceCommand') {
    return { ResourceDescription: { Properties: model(storedName(type, identifier)) } };
  }
  return {};
}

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
    DBClusterSnapshots: [
      { DBClusterSnapshotIdentifier: 'snap', Status: 'available', Engine: 'aurora-postgresql' },
    ],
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
  it('covers every named type of these services that cdkd creates itself', () => {
    const registry = new ProviderRegistry();
    registerAllProviders(registry, classes);
    const named = registry
      .getRegisteredTypes()
      .filter(
        (type) =>
          SERVICES.test(type) &&
          registry.getProviderType(type) === 'sdk' &&
          explicitNamePropertyFor(type) !== undefined
      );
    expect(named.sort()).toEqual(SDK_TYPES);
  });

  it('covers every type of these services whose identifier the template names, or says why not', () => {
    const named = [...PRIMARY_IDENTIFIER_SNAPSHOT].filter(([type, pointers]) => {
      const assigned = (READ_ONLY_PATHS_SNAPSHOT.get(type) ?? []).map((path) => `/properties/${path.join('/')}`);
      return SERVICES.test(type) && pointers.length === 1 && !assigned.includes(pointers[0]!);
    });
    expect(named.map(([type]) => type).sort()).toEqual(
      [...LOWER_CASE_NAME_TYPES, ...Object.values(NOT_LOWER_CASED).flat()].sort()
    );
  });

  it.each(SDK_TYPES)('%s: create records the stored name', async (type) => {
    const property = explicitNamePropertyFor(type)!;
    const result = await scoped('S', () =>
      providerFor(type).create('Logical', type, { ...REST[type], [property]: DECLARED })
    );
    expect(result.physicalId).toBe(STORED);
    expect(JSON.stringify(result.attributes ?? {})).not.toContain(DECLARED);
    const created = sent.filter(({ name }) => name.startsWith('Create'));
    const field = type === 'AWS::ElastiCache::CacheCluster' ? 'CacheClusterId' : property;
    expect(created.map(({ input }) => input[field]).filter((value) => value !== undefined)).toEqual([STORED]);
  });

  it.each([
    ['AWS::DocDB::DBCluster', {}],
    ['AWS::Neptune::DBCluster', {}],
    ['AWS::RDS::DBCluster', {}],
    ['AWS::RDS::DBCluster', { SnapshotIdentifier: 'snap' }],
  ])('%s %j: a create finds the subnet group of an older record', async (type, extra) => {
    await scoped('S', () =>
      providerFor(type).create('Logical', type, { ...REST[type], ...extra, DBSubnetGroupName: 'MyGroup' })
    );
    const named = sent.flatMap(({ input }) => input['DBSubnetGroupName'] ?? []);
    expect(named).toContain('mygroup');
    expect(named).not.toContain('MyGroup');
  });

  it.each(SDK_TYPES)('%s: a generated name is lower-case too', async (type) => {
    const result = await scoped('MixedCaseStack', () =>
      providerFor(type).create('Logical', type, { ...REST[type] })
    );
    expect(result.physicalId).toMatch(/^mixedcasestack/);
    expect(result.physicalId).toBe(result.physicalId.toLowerCase());
  });

  it.each(SDK_TYPES)('%s: import by name records the stored name', async (type) => {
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

  it.each([
    ['AWS::RDS::DBProxy', 'DBProxyName'],
    ['AWS::RDS::DBProxyEndpoint', 'DBProxyEndpointName'],
  ])('%s: an empty %s gets a generated name', async (type, property) => {
    const result = await scoped('MixedCaseStack', () =>
      providerFor(type).create('Logical', type, { ...REST[type], [property]: '' })
    );
    expect(result.physicalId).toMatch(/^mixedcasestack/);
    expect(sent.find(({ name }) => name.startsWith('Create'))?.input[property]).toBe(result.physicalId);
  });

  // AWS answers with the stored name, whatever case the record has.
  it.each(['AWS::RDS::DBProxy', 'AWS::RDS::DBProxyEndpoint'])(
    '%s: a recorded id in the declared case is found, not absent',
    async (type) => {
      const absence = (id: string) =>
        providerFor(type).readResourceAbsence!(id, type, { expectedRegion: 'us-east-1' });
      expect(await absence(DECLARED)).toBe(false);
      answer.of = (_, input) => ({
        ...described(input),
        DBProxies: [{ DBProxyName: 'another' }],
        DBProxyEndpoints: [{ DBProxyEndpointName: 'another' }],
      });
      expect(await absence(DECLARED)).toBeUndefined();
    }
  );

  // Orphan adoption and the attribute healer compare the answer with the id they asked about.
  it.each(SDK_TYPES)('%s: import answers for a recorded id as spelled', async (type) => {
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

  it.each(CC_TYPES)('%s: a Cloud Control create records the stored name', async (type) => {
    answer.of = (name) => cloudControl(type, name, DECLARED);
    const result = await providerFor(type).create('Logical', type, { [nameOf(type)]: DECLARED });
    expect(result.physicalId).toBe(STORED);
    expect(JSON.stringify(result.attributes)).not.toContain(DECLARED);
    const desired = sent.find(({ name }) => name === 'CreateResourceCommand')?.input['DesiredState'];
    expect(JSON.parse(String(desired))).toMatchObject({ [nameOf(type)]: DECLARED });
    expect(sent.find(({ name }) => name === 'GetResourceRequestStatusCommand')?.input).toEqual({
      RequestToken: 'token',
    });
  });

  it('GetAtt of an RDS parameter group name is the stored one', async () => {
    const type = 'AWS::RDS::DBParameterGroup';
    answer.of = (name) => cloudControl(type, name, DECLARED);
    const result = await providerFor(type).create('Logical', type, { DBParameterGroupName: DECLARED });
    expect(result.attributes?.['DBParameterGroupName']).toBe(STORED);
  });

  it('a Cloud Control create of a type that keeps the case records it as declared', async () => {
    const type = 'AWS::RDS::EventSubscription';
    answer.of = (name) => cloudControl(type, name, DECLARED);
    const result = await providerFor(type).create('Logical', type, { SubscriptionName: DECLARED });
    expect(result.physicalId).toBe(DECLARED);
  });

  it.each(CC_TYPES)('%s: a Cloud Control import answers for a recorded id as spelled', async (type) => {
    answer.of = (name) => cloudControl(type, name, DECLARED);
    const result = await providerFor(type).import!({
      logicalId: 'Logical',
      resourceType: type,
      stackName: 'S',
      region: 'us-east-1',
      properties: {},
      knownPhysicalId: DECLARED,
    });
    expect(result?.physicalId).toBe(DECLARED);
  });

  it.each(['AWS::RDS::DBParameterGroup', 'AWS::RDS::DBClusterParameterGroup'])(
    '%s: the emulator route names the group as AWS stores it',
    async (type) => {
      // An emulator may keep the case it is sent.
      answer.of = (_, input) => ({
        DBParameterGroup: { DBParameterGroupName: input['DBParameterGroupName'] },
        DBClusterParameterGroup: { DBClusterParameterGroupName: input['DBClusterParameterGroupName'] },
      });
      const result = await new EmulatorRDSParameterGroupProvider(new RDSProvider()).create('Logical', type, {
        [nameOf(type)]: DECLARED,
        Family: 'postgres16',
        Description: 'd',
      });
      expect(result.physicalId).toBe(STORED);
      expect(result.attributes?.[nameOf(type)]).toBe(STORED);
    }
  );

  it('leaves other types alone', () => {
    expect(storedName('AWS::RDS::EventSubscription', 'MyEvents')).toBe('MyEvents');
    expect(storedName('AWS::IAM::Role', 'MyRole')).toBe('MyRole');
    expect(storedName('AWS::SQS::Queue', 'MyQueue')).toBe('MyQueue');
  });
});
