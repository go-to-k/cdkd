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
import {
  withStackRecords,
  type StackRecordsView,
} from '../../../src/deployment/stack-records-scope.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { ConsoleLogger } from '../../../src/utils/logger.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';
import {
  isRetryableTransientError,
  retryClassificationText,
} from '../../../src/deployment/retryable-errors.js';
import {
  attachmentKeys,
  rotationEngine,
} from '../../../src/provisioning/providers/secretsmanager-secret-target-attachment-provider.js';
import {
  forgetAllWrittenSecretVersions,
  noteWrittenSecretVersion,
  writtenSecretVersion,
  writtenVersionReadDelays,
} from '../../../src/provisioning/secret-written-versions.js';

/** Every call as [command, the client package that sent it]. */
const send = vi.fn();
const client = (name: string) => ({
  send: (cmd: unknown) => send(cmd, name),
  config: { region: async () => 'us-east-1' },
});
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-secrets-manager')>()),
  SecretsManagerClient: function SecretsManagerClient() {
    return client('secrets-manager');
  },
}));
vi.mock('@aws-sdk/client-rds', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-rds')>()),
  RDSClient: function RDSClient() {
    return client('rds');
  },
}));
vi.mock('@aws-sdk/client-docdb', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-docdb')>()),
  DocDBClient: function DocDBClient() {
    return client('docdb');
  },
}));
vi.mock('@aws-sdk/client-redshift', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-redshift')>()),
  RedshiftClient: function RedshiftClient() {
    return client('redshift');
  },
}));
vi.mock('@aws-sdk/client-redshift-serverless', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-redshift-serverless')>()),
  RedshiftServerlessClient: function RedshiftServerlessClient() {
    return client('redshift-serverless');
  },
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
const failure = (run: Promise<unknown>): Promise<Error> =>
  run.then(
    () => new Error('resolved'),
    (e: unknown) => e as Error
  );

beforeEach(() => {
  setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9297' }));
  secret = JSON.stringify({ username: 'admin', password: PASSWORD, extra: 'kept' });
  responses = {};
  send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    const reply = responses[name];
    if (reply instanceof Error) throw reply;
    if (typeof reply === 'function') return (reply as () => unknown)();
    if (reply !== undefined) return reply;
    if (name === 'GetSecretValueCommand') return { ARN, SecretString: secret };
    if (name === 'DescribeSecretCommand') return { ARN };
    if (name === 'PutSecretValueCommand') return { ARN };
    return {};
  });
});
afterEach(() => {
  setAwsEndpointOverrideSource(undefined);
  vi.restoreAllMocks();
});

const awsError = (name: string, message: string) =>
  Object.assign(new Error(message), { name, $metadata: { httpStatusCode: 400 } });

/** Each target type CloudFormation accepts, the read it takes, and what it adds to the secret. */
const TARGETS = [
  {
    targetType: 'AWS::RDS::DBCluster',
    client: 'rds',
    reply: ['DescribeDBClustersCommand', { DBClusters: [{ Engine: 'aurora-postgresql', Endpoint: 'c.local', Port: 5432 }] }],
    adds: { engine: 'postgres', host: 'c.local', port: 5432, dbClusterIdentifier: 'target-1' },
  },
  {
    targetType: 'AWS::RDS::DBInstance',
    client: 'rds',
    reply: ['DescribeDBInstancesCommand', { DBInstances: [{ Engine: 'mysql', Endpoint: { Address: 'i.local', Port: 3306 } }] }],
    adds: { engine: 'mysql', host: 'i.local', port: 3306, dbInstanceIdentifier: 'target-1' },
  },
  {
    targetType: 'AWS::DocDB::DBCluster',
    client: 'docdb',
    reply: ['DescribeDBClustersCommand', { DBClusters: [{ Engine: 'docdb', Endpoint: 'd.local', Port: 27017 }] }],
    adds: { engine: 'mongo', host: 'd.local', port: 27017, dbClusterIdentifier: 'target-1' },
  },
  {
    targetType: 'AWS::DocDB::DBInstance',
    client: 'docdb',
    reply: ['DescribeDBInstancesCommand', { DBInstances: [{ Engine: 'docdb', Endpoint: { Address: 'di.local', Port: 27017 } }] }],
    adds: { engine: 'mongo', host: 'di.local', port: 27017, dbInstanceIdentifier: 'target-1' },
  },
  {
    targetType: 'AWS::Redshift::Cluster',
    client: 'redshift',
    reply: ['DescribeClustersCommand', { Clusters: [{ Endpoint: { Address: 'r.local', Port: 5439 } }] }],
    adds: { engine: 'redshift', host: 'r.local', port: 5439, dbClusterIdentifier: 'target-1' },
  },
  {
    targetType: 'AWS::RedshiftServerless::Namespace',
    client: 'redshift-serverless',
    reply: ['ListWorkgroupsCommand', { workgroups: [{ namespaceName: 'other' }, { namespaceName: 'target-1', endpoint: { address: 'w.local', port: 5439 } }] }],
    adds: { engine: 'redshift', host: 'w.local', port: 5439, namespaceName: 'target-1' },
  },
] as const;
const CLUSTER = TARGETS[0];
const INSTANCE = TARGETS[1];
const ELASTIC = 'AWS::DocDBElastic::Cluster';
const props = (targetType: string, targetId = 'target-1') => ({
  SecretId: 'db',
  TargetId: targetId,
  TargetType: targetType,
});
const record = (properties: Record<string, unknown>): ResourceState =>
  ({ resourceType: TYPE, physicalId: ARN, properties, attributes: {}, dependencies: [] }) as ResourceState;
const survivors = (records: Record<string, ResourceState>): StackRecordsView =>
  ({ live: () => Object.entries(records), survivors: () => Object.entries(records) }) as unknown as StackRecordsView;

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

  it.each(TARGETS)('$targetType: merges the connection keys into the secret through its own client', async (t) => {
    responses[t.reply[0]] = t.reply[1];
    const result = await provider().create('Attachment', TYPE, props(t.targetType));
    expect(result).toEqual({ physicalId: ARN, attributes: {} });
    expect(written()).toEqual({ username: 'admin', password: PASSWORD, extra: 'kept', ...t.adds });
    const put = send.mock.calls.find(([cmd]) => cmd.constructor.name === 'PutSecretValueCommand');
    expect(put![0].input.SecretId).toBe(ARN);
    const read = send.mock.calls.find(([cmd]) => cmd.constructor.name === t.reply[0]);
    expect(read![1]).toBe(t.client);
    // The keys a delete removes are exactly the keys the create added.
    expect(attachmentKeys(t.targetType).sort()).toEqual(Object.keys(t.adds).sort());
  });

  it('overwrites a stale host and port the secret already holds', async () => {
    responses[CLUSTER.reply[0]] = CLUSTER.reply[1];
    secret = JSON.stringify({ password: PASSWORD, host: 'old.local', port: 1, engine: 'mysql' });
    await provider().create('Attachment', TYPE, props(CLUSTER.targetType));
    expect(written()).toEqual({ password: PASSWORD, ...CLUSTER.adds });
  });

  it('reads the version this process just wrote, and records the one it writes (#9805)', async () => {
    responses[CLUSTER.reply[0]] = CLUSTER.reply[1];
    noteWrittenSecretVersion([ARN], 'v-new');
    responses['GetSecretValueCommand'] = () => {
      const get = send.mock.calls.filter(([c]) => c.constructor.name === 'GetSecretValueCommand');
      return get.at(-1)![0].input.VersionId === 'v-new'
        ? { ARN, SecretString: JSON.stringify({ password: 'regenerated' }) }
        : { ARN, SecretString: JSON.stringify({ password: 'stale' }) };
    };
    responses['PutSecretValueCommand'] = { ARN, VersionId: 'v-merged' };
    try {
      await provider().create('Attachment', TYPE, { ...props(CLUSTER.targetType), SecretId: ARN });
      expect(written()).toEqual({ password: 'regenerated', ...CLUSTER.adds });
      expect(writtenSecretVersion(ARN)).toBe('v-merged');
    } finally {
      forgetAllWrittenSecretVersions();
    }
  });

  it('merges into no other version than the one written, and forgets it before its own write (#9805)', async () => {
    responses[CLUSTER.reply[0]] = CLUSTER.reply[1];
    writtenVersionReadDelays.sleep = async () => {};
    try {
      noteWrittenSecretVersion([ARN], 'v-new');
      responses['GetSecretValueCommand'] = () => {
        const get = send.mock.calls.filter(([c]) => c.constructor.name === 'GetSecretValueCommand');
        if (get.at(-1)![0].input.VersionId !== undefined) throw awsError('ResourceNotFoundException', 'no version');
        return { ARN, SecretString: JSON.stringify({ password: 'stale' }) };
      };
      await expect(
        provider().create('Attachment', TYPE, { ...props(CLUSTER.targetType), SecretId: ARN })
      ).rejects.toThrow(/still not readable/);
      // A delete must not read the unreadable version as a deleted secret.
      await expect(
        provider().delete('Attachment', ARN, TYPE, { ...props(CLUSTER.targetType), SecretId: ARN })
      ).rejects.toThrow();
      expect(commands()).not.toContain('PutSecretValueCommand');

      noteWrittenSecretVersion([ARN], 'v-new');
      responses['GetSecretValueCommand'] = { ARN, SecretString: JSON.stringify({ password: 'regenerated' }) };
      responses['PutSecretValueCommand'] = awsError('InternalServiceError', 'may have landed');
      await provider()
        .create('Attachment', TYPE, { ...props(CLUSTER.targetType), SecretId: ARN })
        .catch(() => {});
      expect(writtenSecretVersion(ARN)).toBeUndefined();
    } finally {
      forgetAllWrittenSecretVersions();
      delete writtenVersionReadDelays.sleep;
    }
  });

  it('by name, reads the version written to that secret, and a foreign secret of that name as it is (#9805)', async () => {
    responses[CLUSTER.reply[0]] = CLUSTER.reply[1];
    writtenVersionReadDelays.sleep = async () => {};
    const DB_ARN = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:db-AbCdEf';
    try {
      noteWrittenSecretVersion([DB_ARN], 'v-new');
      let foreign = false;
      responses['GetSecretValueCommand'] = () => {
        const get = send.mock.calls.filter(([c]) => c.constructor.name === 'GetSecretValueCommand');
        const { VersionId } = get.at(-1)![0].input as { VersionId?: string };
        if (VersionId === 'v-new' && !foreign) {
          return { ARN: DB_ARN, SecretString: JSON.stringify({ password: 'regenerated' }) };
        }
        if (VersionId !== undefined) throw awsError('ResourceNotFoundException', 'no version');
        return { ARN: foreign ? 'arn:aws:secretsmanager:us-east-1:999999999999:secret:db-XyZ123' : DB_ARN, SecretString: JSON.stringify({ password: 'theirs' }) };
      };
      await provider().create('Attachment', TYPE, props(CLUSTER.targetType));
      expect(written()).toEqual({ password: 'regenerated', ...CLUSTER.adds });
      noteWrittenSecretVersion([DB_ARN], 'v-new');
      foreign = true;
      send.mockClear();
      await provider().create('Attachment', TYPE, props(CLUSTER.targetType));
      expect(written()).toEqual({ password: 'theirs', ...CLUSTER.adds });
      // The same secret by name, its written version still unreadable: no merge into an older one.
      noteWrittenSecretVersion([DB_ARN], 'v-unreadable');
      foreign = false;
      send.mockClear();
      await expect(provider().create('Attachment', TYPE, props(CLUSTER.targetType))).rejects.toThrow(
        /still not readable/
      );
      expect(commands()).not.toContain('PutSecretValueCommand');
    } finally {
      forgetAllWrittenSecretVersions();
      delete writtenVersionReadDelays.sleep;
    }
  });

  it('writes no new version when the secret already holds the same information', async () => {
    responses[CLUSTER.reply[0]] = CLUSTER.reply[1];
    secret = JSON.stringify({ password: PASSWORD, ...CLUSTER.adds });
    await provider().create('Attachment', TYPE, props(CLUSTER.targetType));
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

  it.each([
    ['a TargetType CloudFormation does not accept', props('AWS::Neptune::DBCluster'), /TargetType must be one of/],
    ['an empty SecretId', { ...props(CLUSTER.targetType), SecretId: ' ' }, /needs SecretId and TargetId/],
    ['an empty TargetId', props(CLUSTER.targetType, ''), /needs SecretId and TargetId/],
  ])('refuses %s before any call', async (_label, bag, message) => {
    expect(() => provider().refuseCreate('Attachment', TYPE, bag)).toThrow(message);
    await expect(provider().create('Attachment', TYPE, bag)).rejects.toThrow(message);
    expect(send).not.toHaveBeenCalled();
  });

  describe('a DocumentDB elastic cluster target', () => {
    it('warns on create and leaves the secret alone', async () => {
      const warn = vi.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation(() => {});
      const result = await provider().create('Attachment', TYPE, props(ELASTIC, 'arn:aws:docdb-elastic:us-east-1:000000000000:cluster/x'));
      expect(result.physicalId).toBe(ARN);
      expect(commands()).toEqual(['DescribeSecretCommand']);
      expect(warn.mock.calls.map(([m]) => String(m)).join('\n')).toMatch(/left unchanged/);
    });

    it('removes nothing on delete: no key was written for it', async () => {
      secret = JSON.stringify({ password: PASSWORD, engine: 'mongo', host: 'h', port: 1 });
      await provider().delete('Attachment', ARN, TYPE, { TargetType: ELASTIC });
      expect(commands()).not.toContain('PutSecretValueCommand');
    });

    it('removes nothing on an update between two elastic clusters', async () => {
      vi.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation(() => {});
      secret = JSON.stringify({ password: PASSWORD, engine: 'mongo', host: 'h', port: 1 });
      await provider().update('Attachment', ARN, TYPE, props(ELASTIC, 'b'), props(ELASTIC, 'a'));
      expect(commands()).not.toContain('PutSecretValueCommand');
    });

    it('moving from a cluster to it removes the cluster keys and adds none', async () => {
      vi.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation(() => {});
      secret = JSON.stringify({ password: PASSWORD, ...CLUSTER.adds });
      await provider().update('Attachment', ARN, TYPE, props(ELASTIC), props(CLUSTER.targetType));
      expect(written()).toEqual({ password: PASSWORD });
    });

    it('reads back nothing (drift unknown)', async () => {
      expect(await provider().readCurrentState(ARN, 'Attachment', TYPE, props(ELASTIC))).toBeUndefined();
      expect(send).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['a non-JSON value', `not json ${PASSWORD}`],
    ['a JSON array', JSON.stringify([PASSWORD])],
    ['a binary secret', undefined],
  ])('refuses %s on create without printing the value', async (_label, value) => {
    responses[CLUSTER.reply[0]] = CLUSTER.reply[1];
    secret = value;
    const error = await failure(provider().create('Attachment', TYPE, props(CLUSTER.targetType)));
    expect(error.message).toMatch(/must hold a JSON object/);
    expect(error.message).not.toContain(PASSWORD);
    expect(commands()).not.toContain('PutSecretValueCommand');
  });

  it.each([
    ['its endpoint and port', { DBClusters: [{ Engine: 'aurora-postgresql' }] }],
    ['its port', { DBClusters: [{ Engine: 'aurora-postgresql', Endpoint: 'c.local' }] }],
    ['its host', { DBClusters: [{ Engine: 'aurora-postgresql', Port: 5432 }] }],
  ])('fails when the target is missing %s', async (_label, reply) => {
    responses['DescribeDBClustersCommand'] = reply;
    await expect(provider().create('Attachment', TYPE, props(CLUSTER.targetType))).rejects.toThrow(
      /reports no endpoint yet/
    );
    expect(commands()).not.toContain('PutSecretValueCommand');
  });

  describe('a Redshift Serverless namespace target', () => {
    it('fails when the namespace does not exist', async () => {
      responses['GetNamespaceCommand'] = awsError('ResourceNotFoundException', 'no namespace');
      await expect(
        provider().create('Attachment', TYPE, props('AWS::RedshiftServerless::Namespace'))
      ).rejects.toThrow(/Failed to create Attachment/);
      expect(commands()).not.toContain('ListWorkgroupsCommand');
      expect(commands()).not.toContain('PutSecretValueCommand');
    });

    it('finds the workgroup on a later page', async () => {
      const pages = [
        { workgroups: [{ namespaceName: 'other' }], nextToken: 't2' },
        { workgroups: [{ namespaceName: 'target-1', endpoint: { address: 'w2.local', port: 5440 } }] },
      ];
      responses['ListWorkgroupsCommand'] = () => pages.shift();
      await provider().create('Attachment', TYPE, props('AWS::RedshiftServerless::Namespace'));
      expect(written()).toMatchObject({ host: 'w2.local', port: 5440, namespaceName: 'target-1' });
      const tokens = send.mock.calls
        .filter(([cmd]) => cmd.constructor.name === 'ListWorkgroupsCommand')
        .map(([cmd]) => cmd.input.nextToken);
      expect(tokens).toEqual([undefined, 't2']);
    });

    it('fails when no workgroup serves the namespace', async () => {
      responses['ListWorkgroupsCommand'] = { workgroups: [{ namespaceName: 'other' }] };
      await expect(
        provider().create('Attachment', TYPE, props('AWS::RedshiftServerless::Namespace'))
      ).rejects.toThrow(/reports no endpoint yet/);
    });
  });

  it("names an AWS failure by its class, never AWS's text, and logs no AWS text once the secret was read", async () => {
    responses[CLUSTER.reply[0]] = CLUSTER.reply[1];
    responses['PutSecretValueCommand'] = awsError('AccessDeniedException', `denied for ${PASSWORD}`);
    const debug = vi.spyOn(ConsoleLogger.prototype, 'debug').mockImplementation(() => {});
    const error = await failure(provider().create('Attachment', TYPE, props(CLUSTER.targetType)));
    expect(error.message).toMatch(/Failed to create Attachment: .*AccessDeniedException/);
    expect(error.message).toMatch(/withheld: this operation read the secret/);
    expect(error.message).not.toContain('--verbose');
    // Nothing reachable from the error, its cause chain included, carries AWS's text.
    let link: unknown = error;
    while (link instanceof Error) {
      expect(link.message).not.toContain(PASSWORD);
      expect(link.stack ?? '').not.toContain(PASSWORD);
      link = link.cause;
    }
    expect((error.cause as Error).name).toBe('AccessDeniedException');
    expect((error.cause as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode).toBe(400);
    expect(debug.mock.calls.flat().join('\n')).not.toContain(PASSWORD);
  });

  it("keeps a retryable phrase of the withheld text, never the rest", async () => {
    responses[CLUSTER.reply[0]] = CLUSTER.reply[1];
    responses['PutSecretValueCommand'] = awsError(
      'AccessDeniedException',
      `${PASSWORD} is not authorized to perform: secretsmanager:PutSecretValue`
    );
    const error = await failure(provider().create('Attachment', TYPE, props(CLUSTER.targetType)));
    const cause = error.cause as Error;
    expect(cause.message).toBe('AccessDeniedException: not authorized to perform');
    expect(cause.message).not.toContain(PASSWORD);
    // The retry layer reads it: a propagation-shaped denial stays retryable.
    expect(isRetryableTransientError(error, retryClassificationText(error))).toBe(true);
    expect(retryClassificationText(error)).not.toContain(PASSWORD);
  });

  it('keeps an explicit deny non-retryable after the secret was read', async () => {
    responses[CLUSTER.reply[0]] = CLUSTER.reply[1];
    responses['PutSecretValueCommand'] = awsError(
      'AccessDeniedException',
      `${PASSWORD} is not authorized to perform: secretsmanager:PutSecretValue with an explicit deny in an identity-based policy`
    );
    const error = await failure(provider().create('Attachment', TYPE, props(CLUSTER.targetType)));
    expect(isRetryableTransientError(error, retryClassificationText(error))).toBe(false);
    expect(retryClassificationText(error)).not.toContain(PASSWORD);
  });

  it('logs AWS text, masked, for a failure before the secret is read', async () => {
    responses['DescribeDBClustersCommand'] = awsError('AccessDeniedException', 'denied on target-1');
    const debug = vi.spyOn(ConsoleLogger.prototype, 'debug').mockImplementation(() => {});
    const mask = (text: string) => text.replaceAll('target-1', '***');
    await failure(provider().create('Attachment', TYPE, props(CLUSTER.targetType), { maskSecrets: mask }));
    const lines = debug.mock.calls.flat().join('\n');
    expect(lines).toContain('denied on ***');
    expect(lines).not.toContain('target-1');
  });

  it("masks a cdkd-authored failure with the operation's masker", async () => {
    responses['DescribeDBClustersCommand'] = { DBClusters: [{}] };
    const mask = (text: string) => text.replaceAll('target-1', '***');
    const error = await failure(
      provider().create('Attachment', TYPE, props(CLUSTER.targetType), { maskSecrets: mask })
    );
    expect(error.message).toContain('*** reports no endpoint yet');
    expect(error.message).not.toContain('target-1');
  });

  it('moves to a new target: drops the old identifier key and adds the new one', async () => {
    responses[INSTANCE.reply[0]] = INSTANCE.reply[1];
    secret = JSON.stringify({ password: PASSWORD, ...CLUSTER.adds });
    const result = await provider().update(
      'Attachment',
      ARN,
      TYPE,
      props(INSTANCE.targetType),
      props(CLUSTER.targetType),
      { expectedRegion: 'us-east-1' }
    );
    expect(result).toEqual({ physicalId: ARN, wasReplaced: false, attributes: {} });
    expect(written()).toEqual({ password: PASSWORD, ...INSTANCE.adds });
  });

  it('refuses an update in another region before reading the secret', async () => {
    await expect(
      provider().update('Attachment', ARN, TYPE, props(CLUSTER.targetType), {}, { expectedRegion: 'eu-west-1' })
    ).rejects.toThrow(/region/i);
    expect(send).not.toHaveBeenCalled();
  });

  describe('delete', () => {
    it('removes only the connection keys of the recorded target', async () => {
      secret = JSON.stringify({ password: PASSWORD, username: 'admin', namespaceName: 'mine', ...CLUSTER.adds });
      await provider().delete('Attachment', ARN, TYPE, { TargetType: CLUSTER.targetType }, { expectedRegion: 'us-east-1' });
      expect(written()).toEqual({ password: PASSWORD, username: 'admin', namespaceName: 'mine' });
    });

    it('with an unreadable recorded TargetType removes every key an attachment writes', async () => {
      secret = JSON.stringify({ password: PASSWORD, ...TARGETS[5].adds, dbInstanceIdentifier: 'x' });
      await provider().delete('Attachment', ARN, TYPE, {});
      expect(written()).toEqual({ password: PASSWORD });
    });

    it('writes nothing when the keys are already gone', async () => {
      await provider().delete('Attachment', ARN, TYPE, { TargetType: CLUSTER.targetType });
      expect(commands()).toEqual(['GetSecretValueCommand']);
    });

    it('warns and writes nothing when the secret holds no JSON object', async () => {
      const warn = vi.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation(() => {});
      secret = `not json ${PASSWORD}`;
      await provider().delete('Attachment', ARN, TYPE, { TargetType: CLUSTER.targetType });
      expect(commands()).toEqual(['GetSecretValueCommand']);
      const lines = warn.mock.calls.flat().join('\n');
      expect(lines).toMatch(/holds no JSON object/);
      expect(lines).not.toContain(PASSWORD);
    });

    it.each([
      ['a deleted secret', awsError('ResourceNotFoundException', 'gone')],
      [
        'a secret scheduled for deletion',
        awsError('InvalidRequestException', 'You can’t perform this operation on the secret because it was marked for deletion.'),
      ],
    ])('treats %s as done', async (_label, error) => {
      responses['GetSecretValueCommand'] = error;
      await expect(
        provider().delete('Attachment', ARN, TYPE, { TargetType: CLUSTER.targetType }, { expectedRegion: 'us-east-1' })
      ).resolves.toBeUndefined();
    });

    it('keeps the record on any other failure, marked not gone whatever its text', async () => {
      responses['GetSecretValueCommand'] = awsError('AccessDeniedException', 'denied');
      const error = await failure(
        provider().delete('NotFoundExceptionAttachment', ARN, TYPE, { TargetType: CLUSTER.targetType })
      );
      expect(error.message).toMatch(/Failed to delete NotFoundExceptionAttachment/);
      expect(isMarkedNotGone(error)).toBe(true);
    });

    it('refuses another region before touching the secret, marked not gone', async () => {
      const error = await failure(provider().delete('Attachment', ARN, TYPE, {}, { expectedRegion: 'eu-west-1' }));
      expect(error.message).toMatch(/region/i);
      expect(isMarkedNotGone(error)).toBe(true);
      expect(send).not.toHaveBeenCalled();
    });

    // A renamed construct: the new record's create ran first, so the old
    // record's delete must leave the secret as the surviving record wrote it.
    it('of a renamed attachment keeps what the surviving record attaches', async () => {
      responses[INSTANCE.reply[0]] = INSTANCE.reply[1];
      secret = JSON.stringify({ password: PASSWORD, ...CLUSTER.adds, ...INSTANCE.adds });
      const view = survivors({ Renamed: record(props(INSTANCE.targetType)) });
      await withStackRecords(view, () =>
        provider().delete('Attachment', ARN, TYPE, props(CLUSTER.targetType))
      );
      expect(written()).toEqual({ password: PASSWORD, ...INSTANCE.adds });
    });

    it('of the create, on a rollback, writes the surviving record back', async () => {
      responses[CLUSTER.reply[0]] = CLUSTER.reply[1];
      secret = JSON.stringify({ password: PASSWORD, ...CLUSTER.adds, ...INSTANCE.adds });
      const view = survivors({ Original: record(props(CLUSTER.targetType)) });
      await withStackRecords(view, () =>
        provider().delete('Renamed', ARN, TYPE, props(INSTANCE.targetType))
      );
      expect(written()).toEqual({ password: PASSWORD, ...CLUSTER.adds });
    });

    it("masks the stack's other names in the survivor failure, message and debug", async () => {
      const debug = vi.spyOn(ConsoleLogger.prototype, 'debug').mockImplementation(() => {});
      responses['DescribeDBInstancesCommand'] = { DBInstances: [{ Engine: 'mysql' }] };
      secret = JSON.stringify({ password: PASSWORD, ...CLUSTER.adds, ...INSTANCE.adds });
      const view = survivors({ Renamed: record(props(INSTANCE.targetType, 'secret-derived-db')) });
      const maskStackSecretNames = (text: string) => text.replaceAll('secret-derived-db', '***');
      const error = await failure(
        withStackRecords(view, () =>
          provider().delete('Attachment', ARN, TYPE, props(CLUSTER.targetType), { maskStackSecretNames })
        )
      );
      expect(error.message).toMatch(/still attaches the secret/);
      expect(error.message).not.toContain('secret-derived-db');
      const lines = debug.mock.calls.flat().join('\n');
      expect(lines).toMatch(/target read failed/);
      expect(lines).not.toContain('secret-derived-db');
    });

    it("masks the delete's own secrets in the survivor failure's debug line", async () => {
      const debug = vi.spyOn(ConsoleLogger.prototype, 'debug').mockImplementation(() => {});
      responses['DescribeDBInstancesCommand'] = awsError('AccessDeniedException', 'denied for resolved-token');
      secret = JSON.stringify({ password: PASSWORD, ...CLUSTER.adds, ...INSTANCE.adds });
      const view = survivors({ Renamed: record(props(INSTANCE.targetType)) });
      const maskSecrets = (text: string) => text.replaceAll('resolved-token', '***');
      await failure(
        withStackRecords(view, () =>
          provider().delete('Attachment', ARN, TYPE, props(CLUSTER.targetType), { maskSecrets })
        )
      );
      const lines = debug.mock.calls.flat().join('\n');
      expect(lines).toContain('denied for ***');
      expect(lines).not.toContain('resolved-token');
    });

    it("fails, writing nothing, when the survivor's target cannot be read", async () => {
      responses['DescribeDBInstancesCommand'] = awsError('AccessDeniedException', 'denied');
      secret = JSON.stringify({ password: PASSWORD, ...CLUSTER.adds, ...INSTANCE.adds });
      const view = survivors({ Renamed: record(props(INSTANCE.targetType)) });
      const error = await failure(
        withStackRecords(view, () => provider().delete('Attachment', ARN, TYPE, props(CLUSTER.targetType)))
      );
      expect(error.message).toMatch(/Renamed still attaches the secret, but its target could not be read/);
      expect(isMarkedNotGone(error)).toBe(true);
      expect(commands()).not.toContain('PutSecretValueCommand');
    });

    it('ignores a surviving record of another secret', async () => {
      secret = JSON.stringify({ password: PASSWORD, ...CLUSTER.adds });
      const other = { ...record(props(INSTANCE.targetType)), physicalId: `${ARN}-other` } as ResourceState;
      await withStackRecords(survivors({ Other: other }), () =>
        provider().delete('Attachment', ARN, TYPE, props(CLUSTER.targetType))
      );
      expect(written()).toEqual({ password: PASSWORD });
    });
  });

  describe('readCurrentState', () => {
    it('reads back the attachment, and nothing else of the secret', async () => {
      secret = JSON.stringify({ password: PASSWORD, ...CLUSTER.adds });
      const read = await provider().readCurrentState(ARN, 'Attachment', TYPE, props(CLUSTER.targetType));
      expect(read).toEqual(props(CLUSTER.targetType));
      expect(JSON.stringify(read)).not.toContain(PASSWORD);
    });

    it.each([
      ['the connection keys are gone', { password: PASSWORD, dbClusterIdentifier: 'target-1' }],
      ['the host is empty', { password: PASSWORD, ...CLUSTER.adds, host: '' }],
      ['the id key names another value', { password: PASSWORD, ...CLUSTER.adds, dbClusterIdentifier: PASSWORD }],
    ])('reports no attachment when %s, echoing nothing of the secret', async (_label, value) => {
      secret = JSON.stringify(value);
      const read = await provider().readCurrentState(ARN, 'Attachment', TYPE, props(CLUSTER.targetType));
      expect(read).toEqual({ SecretId: 'db' });
    });

    it('reads the version this process just wrote; one never readable by id falls back to the secret (#9805)', async () => {
      writtenVersionReadDelays.sleep = async () => {};
      noteWrittenSecretVersion([ARN], 'v-new');
      const asked: Array<string | undefined> = [];
      let byIdReadable = true;
      responses['GetSecretValueCommand'] = () => {
        const get = send.mock.calls.filter(([c]) => c.constructor.name === 'GetSecretValueCommand');
        const id = get.at(-1)![0].input.VersionId as string | undefined;
        asked.push(id);
        if (id !== undefined && !byIdReadable) throw awsError('ResourceNotFoundException', 'no version');
        return { ARN, SecretString: JSON.stringify(id === 'v-new' ? { password: PASSWORD, ...CLUSTER.adds } : { password: PASSWORD }) };
      };
      try {
        expect(await provider().readCurrentState(ARN, 'Attachment', TYPE, props(CLUSTER.targetType))).toEqual(
          props(CLUSTER.targetType)
        );
        expect(asked).toEqual(['v-new']);
        asked.length = 0;
        byIdReadable = false;
        expect(await provider().readCurrentState(ARN, 'Attachment', TYPE, props(CLUSTER.targetType))).toEqual({
          SecretId: 'db',
        });
        expect(asked.filter((a) => a === 'v-new').length).toBeGreaterThan(1);
        expect(asked.at(-1)).toBeUndefined();
      } finally {
        forgetAllWrittenSecretVersions();
        delete writtenVersionReadDelays.sleep;
      }
    });

    it('reads a deleted secret as not found', async () => {
      responses['GetSecretValueCommand'] = awsError('ResourceNotFoundException', 'gone');
      expect(await provider().readCurrentState(ARN, 'Attachment', TYPE, props(CLUSTER.targetType))).toBe(
        RESOURCE_NOT_FOUND
      );
    });
  });

  describe('import', () => {
    const input = (properties: Record<string, unknown>) => ({
      logicalId: 'Attachment',
      resourceType: TYPE,
      stackName: 'Stack',
      region: 'us-east-1',
      properties,
    });

    it('adopts the secret when it holds the declared target, recording its ARN', async () => {
      secret = JSON.stringify({ password: PASSWORD, ...CLUSTER.adds });
      expect(await provider().import(input(props(CLUSTER.targetType)))).toEqual({ physicalId: ARN, attributes: {} });
    });

    it.each([
      ['holds no attachment', { password: PASSWORD }],
      ['is attached to another target', { password: PASSWORD, ...CLUSTER.adds, dbClusterIdentifier: 'other' }],
      ['is attached to a Redshift cluster of the same id', { password: PASSWORD, ...TARGETS[4].adds }],
    ])('adopts nothing when the secret %s', async (_label, value) => {
      secret = JSON.stringify(value);
      expect(await provider().import(input(props(CLUSTER.targetType)))).toBeNull();
    });

    it('adopts nothing for a secret that does not exist', async () => {
      responses['GetSecretValueCommand'] = awsError('ResourceNotFoundException', 'gone');
      expect(await provider().import(input(props(CLUSTER.targetType)))).toBeNull();
    });

    it('adopts no elastic cluster attachment: it writes nothing that would prove one', async () => {
      expect(await provider().import(input(props(ELASTIC)))).toBeNull();
      expect(send).not.toHaveBeenCalled();
    });

    it('adopts nothing for a DocumentDB target whose secret names an RDS cluster of the same id', async () => {
      secret = JSON.stringify({ password: PASSWORD, ...CLUSTER.adds });
      expect(await provider().import(input(props('AWS::DocDB::DBCluster')))).toBeNull();
    });
  });

  describe('readResourceAbsence', () => {
    it('reads a deleted secret as absent and a live one as present', async () => {
      responses['DescribeSecretCommand'] = awsError('ResourceNotFoundException', 'gone');
      expect(await provider().readResourceAbsence(ARN, TYPE, { expectedRegion: 'us-east-1' })).toBe(true);
      responses['DescribeSecretCommand'] = { ARN };
      expect(await provider().readResourceAbsence(ARN, TYPE, { expectedRegion: 'us-east-1' })).toBe(false);
    });

    it('cannot answer when the secret read back is another one', async () => {
      responses['DescribeSecretCommand'] = { ARN: `${ARN}-other` };
      expect(await provider().readResourceAbsence(ARN, TYPE, { expectedRegion: 'us-east-1' })).toBeUndefined();
    });
  });
});
