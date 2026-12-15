import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import {
  runWithRealAws,
  setAwsEndpointOverrideSource,
} from '../../../src/utils/aws-client-defaults.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { ConsoleLogger } from '../../../src/utils/logger.js';
import {
  attachmentKeys,
  rotationEngine,
} from '../../../src/provisioning/providers/secretsmanager-secret-target-attachment-provider.js';

const send = vi.fn();
const client = vi.fn(() => ({ send, config: { region: async () => 'us-east-1' } }));
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-secrets-manager')>()),
  SecretsManagerClient: vi.fn(() => client()),
}));
vi.mock('@aws-sdk/client-rds', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-rds')>()),
  RDSClient: vi.fn(() => client()),
}));
vi.mock('@aws-sdk/client-docdb', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-docdb')>()),
  DocDBClient: vi.fn(() => client()),
}));
vi.mock('@aws-sdk/client-redshift', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-redshift')>()),
  RedshiftClient: vi.fn(() => client()),
}));
vi.mock('@aws-sdk/client-redshift-serverless', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-redshift-serverless')>()),
  RedshiftServerlessClient: vi.fn(() => client()),
}));

const TYPE = 'AWS::SecretsManager::SecretTargetAttachment';
const ARN = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:db-AbCdEf';
const PASSWORD = 'pw-Zq8!never-printed';
const classes = await loadProviderClasses();

function registry(): ProviderRegistry {
  const reg = new ProviderRegistry();
  registerAllProviders(reg, classes);
  return reg;
}
const provider = () =>
  registry().getProvider(TYPE) as InstanceType<
    typeof classes.EmulatorSecretTargetAttachmentProvider
  >;

let secret: string | undefined;
let responses: Record<string, unknown>;
const commands = () => send.mock.calls.map(([cmd]) => cmd.constructor.name as string);
const written = (): Record<string, unknown> => {
  const put = send.mock.calls.find(([cmd]) => cmd.constructor.name === 'PutSecretValueCommand');
  return JSON.parse(put![0].input.SecretString as string) as Record<string, unknown>;
};

beforeEach(() => {
  setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9297' }));
  secret = JSON.stringify({ username: 'admin', password: PASSWORD, extra: 'kept' });
  responses = {};
  send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    if (name === 'GetSecretValueCommand') return { ARN, SecretString: secret };
    if (name === 'DescribeSecretCommand') return { ARN };
    if (name === 'PutSecretValueCommand') return { ARN };
    const reply = responses[name];
    if (reply instanceof Error) throw reply;
    return reply ?? {};
  });
});
afterEach(() => setAwsEndpointOverrideSource(undefined));

const awsError = (name: string, message: string) =>
  Object.assign(new Error(message), { name, $metadata: { httpStatusCode: 400 } });

/** Each target type CloudFormation accepts, the read it takes, and what it adds to the secret. */
const TARGETS = [
  {
    targetType: 'AWS::RDS::DBCluster',
    reply: ['DescribeDBClustersCommand', { DBClusters: [{ Engine: 'aurora-postgresql', Endpoint: 'c.local', Port: 5432 }] }],
    adds: { engine: 'postgres', host: 'c.local', port: 5432, dbClusterIdentifier: 'target-1' },
  },
  {
    targetType: 'AWS::RDS::DBInstance',
    reply: ['DescribeDBInstancesCommand', { DBInstances: [{ Engine: 'mysql', Endpoint: { Address: 'i.local', Port: 3306 } }] }],
    adds: { engine: 'mysql', host: 'i.local', port: 3306, dbInstanceIdentifier: 'target-1' },
  },
  {
    targetType: 'AWS::DocDB::DBCluster',
    reply: ['DescribeDBClustersCommand', { DBClusters: [{ Engine: 'docdb', Endpoint: 'd.local', Port: 27017 }] }],
    adds: { engine: 'mongo', host: 'd.local', port: 27017, dbClusterIdentifier: 'target-1' },
  },
  {
    targetType: 'AWS::DocDB::DBInstance',
    reply: ['DescribeDBInstancesCommand', { DBInstances: [{ Engine: 'docdb', Endpoint: { Address: 'di.local', Port: 27017 } }] }],
    adds: { engine: 'mongo', host: 'di.local', port: 27017, dbInstanceIdentifier: 'target-1' },
  },
  {
    targetType: 'AWS::Redshift::Cluster',
    reply: ['DescribeClustersCommand', { Clusters: [{ Endpoint: { Address: 'r.local', Port: 5439 } }] }],
    adds: { engine: 'redshift', host: 'r.local', port: 5439, dbClusterIdentifier: 'target-1' },
  },
  {
    targetType: 'AWS::RedshiftServerless::Namespace',
    reply: ['ListWorkgroupsCommand', { workgroups: [{ namespaceName: 'other' }, { namespaceName: 'target-1', endpoint: { address: 'w.local', port: 5439 } }] }],
    adds: { engine: 'redshift', host: 'w.local', port: 5439, namespaceName: 'target-1' },
  },
] as const;

describe('AWS Emulator SecretTargetAttachment (#8349)', () => {
  it('selects the SDK route only for a new emulator record; real AWS and recorded CC keep Cloud Control', () => {
    const reg = registry();
    expect(reg.getProviderFor({ resourceType: TYPE }).provisionedBy).toBe('sdk');
    expect(reg.getProviderFor({ resourceType: TYPE, provisionedBy: 'cc-api' }).provisionedBy).toBe(
      'cc-api'
    );
    expect(runWithRealAws(() => registry().getProviderFor({ resourceType: TYPE })).provisionedBy).toBe(
      'cc-api'
    );
    setAwsEndpointOverrideSource(undefined);
    expect(registry().getProviderFor({ resourceType: TYPE }).provisionedBy).toBe('cc-api');
  });

  it.each(TARGETS)('$targetType: merges the connection keys into the secret', async (t) => {
    responses[t.reply[0]] = t.reply[1];
    const props = { SecretId: 'db', TargetId: 'target-1', TargetType: t.targetType };
    const result = await provider().create('Attachment', TYPE, props);
    expect(result).toEqual({ physicalId: ARN, attributes: {} });
    expect(written()).toEqual({ username: 'admin', password: PASSWORD, extra: 'kept', ...t.adds });
    const put = send.mock.calls.find(([cmd]) => cmd.constructor.name === 'PutSecretValueCommand');
    expect(put![0].input.SecretId).toBe(ARN);
    // The keys a delete removes are exactly the keys the create added.
    expect(attachmentKeys(t.targetType).sort()).toEqual(Object.keys(t.adds).sort());
  });

  it('writes no new version when the secret already holds the same information', async () => {
    responses['DescribeDBClustersCommand'] = TARGETS[0].reply[1];
    secret = JSON.stringify({ password: PASSWORD, ...TARGETS[0].adds });
    await provider().create('Attachment', TYPE, {
      SecretId: 'db',
      TargetId: 'target-1',
      TargetType: 'AWS::RDS::DBCluster',
    });
    expect(commands()).not.toContain('PutSecretValueCommand');
  });

  it.each([
    ['aurora', 'mysql'],
    ['aurora-mysql', 'mysql'],
    ['mysql', 'mysql'],
    ['aurora-postgresql', 'postgres'],
    ['postgres', 'postgres'],
    ['mariadb', 'mariadb'],
    ['oracle-ee', 'oracle'],
    ['sqlserver-ex', 'sqlserver'],
    ['db2-se', 'db2'],
    ['custom-oracle-ee', 'custom-oracle-ee'],
  ])('maps the RDS engine %s to %s', (engine, expected) => {
    expect(rotationEngine(engine)).toBe(expected);
  });

  it('refuses a TargetType CloudFormation does not accept before any call', async () => {
    const props = { SecretId: 'db', TargetId: 't', TargetType: 'AWS::Neptune::DBCluster' };
    expect(() => provider().refuseCreate('Attachment', TYPE, props)).toThrow(/TargetType must be one of/);
    await expect(provider().create('Attachment', TYPE, props)).rejects.toThrow(/TargetType/);
    expect(send).not.toHaveBeenCalled();
  });

  it('warns and leaves the secret alone for a DocumentDB elastic cluster', async () => {
    const warn = vi.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation(() => {});
    const result = await provider().create('Attachment', TYPE, {
      SecretId: 'db',
      TargetId: 'arn:aws:docdb-elastic:us-east-1:000000000000:cluster/x',
      TargetType: 'AWS::DocDBElastic::Cluster',
    });
    expect(result.physicalId).toBe(ARN);
    expect(commands()).toEqual(['DescribeSecretCommand']);
    expect(warn.mock.calls.map(([m]) => String(m)).join('\n')).toMatch(/left unchanged/);
  });

  it.each([
    ['a non-JSON value', `not json ${PASSWORD}`],
    ['a JSON array', JSON.stringify([PASSWORD])],
    ['a binary secret', undefined],
  ])('refuses %s without printing the value', async (_label, value) => {
    responses['DescribeDBClustersCommand'] = TARGETS[0].reply[1];
    secret = value;
    const error = await provider()
      .create('Attachment', TYPE, { SecretId: 'db', TargetId: 'target-1', TargetType: 'AWS::RDS::DBCluster' })
      .then(() => new Error('resolved'), (e: unknown) => e as Error);
    expect(error.message).toMatch(/must hold a JSON object/);
    expect(error.message).not.toContain(PASSWORD);
    expect(commands()).not.toContain('PutSecretValueCommand');
  });

  it('fails when the target reports no endpoint yet', async () => {
    responses['DescribeDBClustersCommand'] = { DBClusters: [{ Engine: 'aurora-postgresql' }] };
    await expect(
      provider().create('Attachment', TYPE, {
        SecretId: 'db',
        TargetId: 'target-1',
        TargetType: 'AWS::RDS::DBCluster',
      })
    ).rejects.toThrow(/reports no endpoint yet/);
    expect(commands()).not.toContain('PutSecretValueCommand');
  });

  it("names an AWS failure by its class, never AWS's text", async () => {
    responses['DescribeDBClustersCommand'] = TARGETS[0].reply[1];
    send.mockImplementationOnce(async () => TARGETS[0].reply[1]);
    send.mockImplementationOnce(async () => {
      throw awsError('AccessDeniedException', `denied for ${PASSWORD}`);
    });
    const error = await provider()
      .create('Attachment', TYPE, { SecretId: 'db', TargetId: 'target-1', TargetType: 'AWS::RDS::DBCluster' })
      .then(() => new Error('resolved'), (e: unknown) => e as Error);
    expect(error.message).toMatch(/Failed to create Attachment: .*AccessDeniedException/);
    expect(error.message).not.toContain(PASSWORD);
  });

  it('moves to a new target: drops the old identifier key and adds the new one', async () => {
    responses['DescribeDBInstancesCommand'] = TARGETS[1].reply[1];
    secret = JSON.stringify({ password: PASSWORD, ...TARGETS[0].adds });
    const result = await provider().update(
      'Attachment',
      ARN,
      TYPE,
      { SecretId: 'db', TargetId: 'target-1', TargetType: 'AWS::RDS::DBInstance' },
      { SecretId: 'db', TargetId: 'target-1', TargetType: 'AWS::RDS::DBCluster' },
      { expectedRegion: 'us-east-1' }
    );
    expect(result).toEqual({ physicalId: ARN, wasReplaced: false, attributes: {} });
    expect(written()).toEqual({ password: PASSWORD, ...TARGETS[1].adds });
  });

  it('refuses an update in another region before reading the secret', async () => {
    await expect(
      provider().update(
        'Attachment',
        ARN,
        TYPE,
        { SecretId: 'db', TargetId: 't', TargetType: 'AWS::RDS::DBCluster' },
        {},
        { expectedRegion: 'eu-west-1' }
      )
    ).rejects.toThrow(/region/i);
    expect(send).not.toHaveBeenCalled();
  });

  it('delete removes only the connection keys of the recorded target', async () => {
    secret = JSON.stringify({ password: PASSWORD, username: 'admin', ...TARGETS[0].adds });
    await provider().delete('Attachment', ARN, TYPE, { TargetType: 'AWS::RDS::DBCluster' }, {
      expectedRegion: 'us-east-1',
    });
    expect(written()).toEqual({ password: PASSWORD, username: 'admin' });
  });

  it('delete with an unreadable recorded TargetType removes every key an attachment writes', async () => {
    secret = JSON.stringify({ password: PASSWORD, ...TARGETS[5].adds });
    await provider().delete('Attachment', ARN, TYPE, {});
    expect(written()).toEqual({ password: PASSWORD });
  });

  it('delete writes nothing when the keys are already gone', async () => {
    await provider().delete('Attachment', ARN, TYPE, { TargetType: 'AWS::RDS::DBCluster' });
    expect(commands()).toEqual(['GetSecretValueCommand']);
  });

  it.each([
    ['a deleted secret', awsError('ResourceNotFoundException', 'gone')],
    [
      'a secret scheduled for deletion',
      awsError('InvalidRequestException', 'You can’t perform this operation on the secret because it was marked for deletion.'),
    ],
  ])('delete treats %s as done', async (_label, error) => {
    send.mockImplementationOnce(async () => {
      throw error;
    });
    await expect(
      provider().delete('Attachment', ARN, TYPE, { TargetType: 'AWS::RDS::DBCluster' }, {
        expectedRegion: 'us-east-1',
      })
    ).resolves.toBeUndefined();
  });

  it('delete keeps the record on any other failure', async () => {
    send.mockImplementationOnce(async () => {
      throw awsError('InvalidRequestException', 'something else');
    });
    await expect(
      provider().delete('Attachment', ARN, TYPE, { TargetType: 'AWS::RDS::DBCluster' })
    ).rejects.toThrow(/Failed to delete Attachment/);
  });

  it('delete refuses another region before touching the secret', async () => {
    await expect(
      provider().delete('Attachment', ARN, TYPE, {}, { expectedRegion: 'eu-west-1' })
    ).rejects.toThrow(/region/i);
    expect(send).not.toHaveBeenCalled();
  });

  it('reads back the attachment, and nothing else of the secret', async () => {
    secret = JSON.stringify({ password: PASSWORD, ...TARGETS[0].adds });
    const props = { SecretId: 'db', TargetId: 'target-1', TargetType: 'AWS::RDS::DBCluster' };
    const read = await provider().readCurrentState(ARN, 'Attachment', TYPE, props);
    expect(read).toEqual(props);
    expect(JSON.stringify(read)).not.toContain(PASSWORD);

    secret = JSON.stringify({ password: PASSWORD, dbClusterIdentifier: 'target-1' });
    expect(await provider().readCurrentState(ARN, 'Attachment', TYPE, props)).toEqual({
      SecretId: 'db',
    });

    send.mockImplementationOnce(async () => {
      throw awsError('ResourceNotFoundException', 'gone');
    });
    expect(await provider().readCurrentState(ARN, 'Attachment', TYPE, props)).toBe(
      RESOURCE_NOT_FOUND
    );
  });

  it('imports by the secret, recording its ARN', async () => {
    const result = await provider().import({
      logicalId: 'Attachment',
      resourceType: TYPE,
      stackName: 'Stack',
      region: 'us-east-1',
      properties: { SecretId: 'db', TargetId: 't', TargetType: 'AWS::RDS::DBCluster' },
    });
    expect(result).toEqual({ physicalId: ARN, attributes: {} });
  });
});
