import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockCloudFormationSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudFormation: { send: mockCloudFormationSend },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn(() => child) };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  clearWriteOnlyPropertiesCache,
  getWriteOnlyKeysKeptWhenOmitted,
  getWriteOnlyKeysKeptWhenOmittedOnRevert,
  writeOnlyKeysKeptWhenOmittedTable,
} from '../../../src/provisioning/write-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';

/**
 * go-to-k/cdkd#8485: the kept-when-omitted rows measured for keys write-only
 * only through a nested member, on a value that sets the member. An unchanged
 * key stays out of a patch changing only what was measured beside it (the
 * tags, a keyspace's client-side timestamps, a compute environment's state);
 * any other sibling's change or re-send re-adds it.
 */

type PatchOp = { op: string; path: string; value?: unknown };
type Bag = Record<string, unknown>;

const TAGS_A = [{ Key: 'k', Value: 'a' }];
const TAGS_B = [{ Key: 'k', Value: 'b' }];

function writeOnlyOf(type: string): ReadonlySet<string> {
  return new Set((WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).map((path) => path[0]!));
}

function schemaOf(type: string): string {
  const paths = WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? [];
  return JSON.stringify({ writeOnlyProperties: paths.map((p) => `/properties/${p.join('/')}`) });
}

function patches(): PatchOp[][] {
  return mockCloudControlSend.mock.calls
    .map((c) => c[0] as { constructor: { name: string }; input: { PatchDocument?: string } })
    .filter((c) => c.constructor.name === 'UpdateResourceCommand')
    .map((c) => JSON.parse(c.input.PatchDocument!) as PatchOp[]);
}

const KEYSPACE = 'AWS::Cassandra::Keyspace';
const REPLICATION = { ReplicationStrategy: 'MULTI_REGION', RegionList: ['us-east-1', 'us-west-2'] };
const SES = 'AWS::SES::EmailIdentity';
const DKIM = { DomainSigningSelector: 's', DomainSigningPrivateKey: 'k' };
const DSQL = 'AWS::DSQL::Cluster';
const MULTI_REGION = { WitnessRegion: 'us-west-2', MultiRegionEnabled: true };

describe('nested write-only rows at the wire (go-to-k/cdkd#8485)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    clearWriteOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    mockCloudFormationSend.mockImplementation((cmd: { input: { TypeName?: string } }) =>
      Promise.resolve({ Schema: schemaOf(cmd.input.TypeName ?? '') })
    );
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'UpdateResourceCommand') return Promise.resolve({ ProgressEvent: { RequestToken: 't' } });
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'id-1' } });
      }
      return Promise.resolve({});
    });
    provider = new CloudControlProvider();
    vi.spyOn(provider, 'sleep').mockResolvedValue(undefined);
  });

  const update = (type: string, desired: Bag, previous: Bag) =>
    provider.update('R', 'id-1', type, desired, previous, undefined);

  it('a multi-region keyspace: a Tags-only patch leaves the region list out (its re-send is refused)', async () => {
    await update(
      KEYSPACE,
      { ReplicationSpecification: REPLICATION, Tags: TAGS_B },
      { ReplicationSpecification: REPLICATION, Tags: TAGS_A }
    );
    expect(patches()).toEqual([[{ op: 'add', path: '/Tags', value: TAGS_B }]]);
  });

  it('a keyspace re-sends ClientSideTimestampsEnabled beside the omitted region list, as measured', async () => {
    const bag = { ReplicationSpecification: REPLICATION, ClientSideTimestampsEnabled: true };
    await update(KEYSPACE, { ...bag, Tags: TAGS_B }, { ...bag, Tags: TAGS_A });
    const [patch] = patches();
    expect(patch).toContainEqual({ op: 'add', path: '/ClientSideTimestampsEnabled', value: true });
    expect(patch!.some((op) => op.path === '/ReplicationSpecification')).toBe(false);
  });

  it('a BYODKIM identity: Tags-only leaves the key out; another sibling change re-adds it', async () => {
    await update(SES, { DkimSigningAttributes: DKIM, Tags: TAGS_B }, { DkimSigningAttributes: DKIM, Tags: TAGS_A });
    await update(
      SES,
      { DkimSigningAttributes: DKIM, FeedbackAttributes: { EmailForwardingEnabled: false } },
      { DkimSigningAttributes: DKIM, FeedbackAttributes: { EmailForwardingEnabled: true } }
    );
    expect(patches()[0]).toEqual([{ op: 'add', path: '/Tags', value: TAGS_B }]);
    expect(patches()[1]).toContainEqual({ op: 'add', path: '/DkimSigningAttributes', value: DKIM });
  });

  it('a multi-Region DSQL cluster: Tags-only leaves the key out (its re-send calls UpdateCluster); another sibling change re-adds it', async () => {
    await update(DSQL, { MultiRegionProperties: MULTI_REGION, Tags: TAGS_B }, { MultiRegionProperties: MULTI_REGION, Tags: TAGS_A });
    await update(
      DSQL,
      { MultiRegionProperties: MULTI_REGION, DeletionProtectionEnabled: false },
      { MultiRegionProperties: MULTI_REGION, DeletionProtectionEnabled: true }
    );
    expect(patches()[0]).toEqual([{ op: 'add', path: '/Tags', value: TAGS_B }]);
    expect(patches()[1]).toContainEqual({ op: 'add', path: '/MultiRegionProperties', value: MULTI_REGION });
  });

  it('a DSQL cluster declaring KmsEncryptionKey re-sends the key: never measured beside the omission', async () => {
    const bag = { MultiRegionProperties: MULTI_REGION, KmsEncryptionKey: 'AWS_OWNED_KMS_KEY' };
    await update(DSQL, { ...bag, Tags: TAGS_B }, { ...bag, Tags: TAGS_A });
    expect(patches()[0]).toContainEqual({ op: 'add', path: '/MultiRegionProperties', value: MULTI_REGION });
  });

  it('a DSQL cluster declaring an unchanged Source still leaves the key out: Source is create-only, never re-sent unchanged', async () => {
    const source = { PointInTime: { SourceClusterIdentifier: 'src', Target: { Timestamp: '2026-01-01T00:00:00Z' } } };
    const bag = { MultiRegionProperties: MULTI_REGION, Source: source };
    const schema = { ...JSON.parse(schemaOf(DSQL)), createOnlyProperties: ['/properties/Source'] };
    mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify(schema) });
    await update(DSQL, { ...bag, Tags: TAGS_B }, { ...bag, Tags: TAGS_A });
    expect(patches()[0]).toEqual([{ op: 'add', path: '/Tags', value: TAGS_B }]);
  });

  it('an S3 bucket: a Tags-only patch leaves a lifecycle with a delete-marker rule out; a sibling change re-adds it', async () => {
    const rules = { Rules: [{ Id: 'r', Status: 'Enabled', ExpiredObjectDeleteMarker: true }] };
    await update('AWS::S3::Bucket', { LifecycleConfiguration: rules, Tags: TAGS_B }, { LifecycleConfiguration: rules, Tags: TAGS_A });
    await update(
      'AWS::S3::Bucket',
      { LifecycleConfiguration: rules, VersioningConfiguration: { Status: 'Enabled' } },
      { LifecycleConfiguration: rules }
    );
    expect(patches()[0]).toEqual([{ op: 'add', path: '/Tags', value: TAGS_B }]);
    expect(patches()[1]).toContainEqual({ op: 'add', path: '/LifecycleConfiguration', value: rules });
  });

  it('an S3 lifecycle holding no write-only member still follows #8496 beside a sibling change', async () => {
    const rules = { Rules: [{ Id: 'r', Status: 'Enabled', ExpirationInDays: 30 }] };
    await provider.update(
      'R',
      'id-1',
      'AWS::S3::Bucket',
      { LifecycleConfiguration: rules, VersioningConfiguration: { Status: 'Enabled' } },
      { LifecycleConfiguration: rules },
      { observedBeforeUpdate: { LifecycleConfiguration: rules } } as never
    );
    expect(patches()[0]!.some((op) => op.path === '/LifecycleConfiguration')).toBe(false);
  });

  it('a write-only key #8496 leaves out unchanged does not cancel the row; a changed one re-adds it', async () => {
    const rules = { Rules: [{ Id: 'r', Status: 'Enabled', ExpiredObjectDeleteMarker: true }] };
    const repl = { Role: 'arn:r', Rules: [{ Status: 'Enabled', Destination: { Bucket: 'arn:b' } }] };
    const observed = { LifecycleConfiguration: { Rules: [{ Id: 'r', Status: 'Enabled' }] }, ReplicationConfiguration: repl };
    const bag = { LifecycleConfiguration: rules, ReplicationConfiguration: repl };
    const context = { observedBeforeUpdate: observed } as never;
    await provider.update('R', 'id-1', 'AWS::S3::Bucket', { ...bag, Tags: TAGS_B }, { ...bag, Tags: TAGS_A }, context);
    const repl2 = { ...repl, Role: 'arn:r2' };
    await provider.update('R', 'id-1', 'AWS::S3::Bucket', { ...bag, ReplicationConfiguration: repl2 }, bag, context);
    expect(patches()[0]).toEqual([{ op: 'add', path: '/Tags', value: TAGS_B }]);
    expect(patches()[1]).toContainEqual({ op: 'add', path: '/LifecycleConfiguration', value: rules });
  });

  it('a changed region list goes out whole', async () => {
    const more = { ...REPLICATION, RegionList: [...REPLICATION.RegionList, 'eu-west-1'] };
    await update(KEYSPACE, { ReplicationSpecification: more }, { ReplicationSpecification: REPLICATION });
    expect(patches()[0]).toContainEqual({ op: 'add', path: '/ReplicationSpecification', value: more });
  });
});

describe('a row key travelling with every key but the measured ones (go-to-k/cdkd#8485)', () => {
  // Only the declared keys: a row names undeclared ones too, inert.
  const kept = (type: string, desired: Bag, previous: Bag): string[] =>
    [...getWriteOnlyKeysKeptWhenOmitted(type, desired, previous, writeOnlyOf(type))]
      .filter((key) => desired[key] !== undefined)
      .sort();

  const DMS = 'AWS::DMS::Endpoint';
  const MONGO = { ServerName: 'h', Password: 'p', AuthType: 'password' };

  it('a DMS settings key: kept beside the tags, re-added beside any other change or re-sent write-only key', () => {
    const base = { EngineName: 'mongodb', MongoDbSettings: MONGO, Password: 'p', Tags: TAGS_A };
    expect(kept(DMS, { ...base, Tags: TAGS_B }, base)).toEqual(['MongoDbSettings', 'Password']);
    // A sibling change re-sends the settings key, which re-adds Password too:
    // Password was never measured beside a re-sent settings key.
    expect(kept(DMS, { ...base, SslMode: 'require' }, base)).toEqual([]);
    // ExtraConnectionAttributes is re-sent (measured beside Password only).
    const withAttrs = { ...base, ExtraConnectionAttributes: 'a=b' };
    expect(kept(DMS, withAttrs, withAttrs)).toEqual([]);
    // A sibling present on one side only is a change too.
    expect(kept(DMS, base, { ...base, CertificateArn: 'arn:c' })).toEqual([]);
  });

  it('a top-level ServerName change re-sends MongoDbSettings and so the unchanged Password (never measured together)', () => {
    const base = {
      EngineName: 'mongodb',
      ServerName: 'h1',
      Password: 'p',
      MongoDbSettings: { AuthType: 'password', Password: 'mp' },
    };
    expect(kept(DMS, base, base)).toEqual(['MongoDbSettings', 'Password']);
    expect(kept(DMS, { ...base, ServerName: 'h2' }, base)).toEqual([]);
  });

  it('a changed Password re-adds the unchanged settings key, and the reverse (a changed key goes out anyway)', () => {
    const base = { EngineName: 'mongodb', MongoDbSettings: MONGO, Password: 'p' };
    // The changed Password goes out; the settings key then goes with it.
    expect(kept(DMS, { ...base, Password: 'q' }, base)).toEqual([]);
    expect(kept(DMS, { ...base, MongoDbSettings: { ...MONGO, ServerName: 'g' } }, base)).toEqual([]);
  });

  it('a Batch compute environment: a State change keeps ComputeResources and its row siblings out', () => {
    const type = 'AWS::Batch::ComputeEnvironment';
    const base = {
      Type: 'MANAGED',
      State: 'ENABLED',
      ReplaceComputeEnvironment: false,
      UpdatePolicy: { TerminateJobsOnUpdate: false },
      ComputeResources: { Type: 'EC2', AllocationStrategy: 'BEST_FIT_PROGRESSIVE', UpdateToLatestImageVersion: true },
    };
    expect(kept(type, { ...base, State: 'DISABLED' }, base)).toEqual([
      'ComputeResources',
      'ReplaceComputeEnvironment',
      'UpdatePolicy',
    ]);
    // A ServiceRole change re-adds all three, as before #8485.
    expect(kept(type, { ...base, ServiceRole: 'arn:r2' }, { ...base, ServiceRole: 'arn:r1' })).toEqual([]);
  });

  // Literal: a row whose rule turns into a list must fail here, not vanish.
  const EVERY_KEY_ROWS = [
    ['AWS::AmazonMQ::Broker', 'LdapServerMetadata'],
    ['AWS::Backup::BackupVault', 'LockConfiguration'],
    ['AWS::Batch::ComputeEnvironment', 'ComputeResources'],
    ...['DocDb', 'GcpMySQL', 'Kafka', 'MicrosoftSqlServer', 'MongoDb', 'Oracle', 'Redis', 'Redshift', 'S3'].map(
      (engine) => ['AWS::DMS::Endpoint', `${engine}Settings`] as const
    ),
    ['AWS::Connect::Workspace', 'Media'],
    ['AWS::DataSync::LocationFSxONTAP', 'Protocol'],
    ['AWS::MediaLive::Input', 'Destinations'],
    ['AWS::RedshiftServerless::ExpressConfiguration', 'LoggingConfiguration'],
    ['AWS::OpenSearchServerless::Index', 'Settings'],
    ['AWS::SageMaker::InferenceComponent', 'RuntimeConfig'],
    ['AWS::SageMaker::InferenceComponent', 'Specifications'],
    ['AWS::DSQL::Cluster', 'MultiRegionProperties'],
    ['AWS::DynamoDB::GlobalTable', 'GlobalSecondaryIndexes'],
    ['AWS::DynamoDB::GlobalTable', 'Replicas'],
    ['AWS::DynamoDB::GlobalTable', 'WriteProvisionedThroughputSettings'],
    ['AWS::EC2::SecurityGroup', 'SecurityGroupIngress'],
    ['AWS::EFS::FileSystem', 'ReplicationConfiguration'],
    ['AWS::Elasticsearch::Domain', 'AdvancedSecurityOptions'],
    ['AWS::OpenSearchService::Domain', 'AdvancedSecurityOptions'],
    ['AWS::S3::Bucket', 'LifecycleConfiguration'],
    ['AWS::S3::Bucket', 'MetadataConfiguration'],
    ['AWS::S3::Bucket', 'ReplicationConfiguration'],
    ['AWS::SES::EmailIdentity', 'DkimSigningAttributes'],
  ] as const;

  it('names exactly the rows travelling with every sibling', () => {
    const table = [...writeOnlyKeysKeptWhenOmittedTable()].flatMap(([type, t]) =>
      [...t.travelsWithEveryKey].map((key) => `${type} ${key}`)
    );
    expect(table.sort()).toEqual(EVERY_KEY_ROWS.map(([type, key]) => `${type} ${key}`).sort());
  });

  // The siblings each row was MEASURED beside (#8485): widening one needs a
  // measurement, so it fails here first.
  const MEASURED_EXCEPT: Record<string, readonly string[]> = {
    'AWS::AmazonMQ::Broker LdapServerMetadata': [
      'Configuration',
      'EngineVersion',
      'HostInstanceType',
      'Logs',
      'MaintenanceWindowStartTime',
      'SecurityGroups',
      'Tags',
    ],
    'AWS::Backup::BackupVault LockConfiguration': ['BackupVaultTags'],
    'AWS::Batch::ComputeEnvironment ComputeResources': ['State'],
    'AWS::DSQL::Cluster MultiRegionProperties': ['Tags'],
    'AWS::DynamoDB::GlobalTable GlobalSecondaryIndexes': ['Replicas', 'StreamSpecification'],
    'AWS::DynamoDB::GlobalTable Replicas': ['StreamSpecification'],
    'AWS::DynamoDB::GlobalTable WriteProvisionedThroughputSettings': ['Replicas', 'StreamSpecification'],
    'AWS::EC2::SecurityGroup SecurityGroupIngress': ['Tags'],
    'AWS::Connect::Workspace Media': ['Tags'],
    'AWS::DataSync::LocationFSxONTAP Protocol': ['Subdirectory', 'Tags'],
    'AWS::MediaLive::Input Destinations': ['InputSecurityGroups', 'Name', 'Tags'],
    'AWS::RedshiftServerless::ExpressConfiguration LoggingConfiguration': ['ConfigParameters'],
    'AWS::OpenSearchServerless::Index Settings': ['Mappings'],
    'AWS::SageMaker::InferenceComponent RuntimeConfig': ['Specifications', 'Tags'],
    'AWS::SageMaker::InferenceComponent Specifications': ['RuntimeConfig', 'Tags'],
    'AWS::EFS::FileSystem ReplicationConfiguration': [
      'BackupPolicy',
      'BypassPolicyLockoutSafetyCheck',
      'FileSystemPolicy',
      'FileSystemProtection',
      'FileSystemTags',
      'LifecyclePolicies',
      'ThroughputMode',
    ],
    'AWS::Elasticsearch::Domain AdvancedSecurityOptions': ['Tags'],
    'AWS::OpenSearchService::Domain AdvancedSecurityOptions': ['Tags'],
    'AWS::S3::Bucket LifecycleConfiguration': ['Tags'],
    'AWS::S3::Bucket MetadataConfiguration': [
      'BucketEncryption',
      'LifecycleConfiguration',
      'PublicAccessBlockConfiguration',
      'Tags',
      'VersioningConfiguration',
    ],
    'AWS::S3::Bucket ReplicationConfiguration': ['Tags'],
    'AWS::SES::EmailIdentity DkimSigningAttributes': ['Tags'],
    ...Object.fromEntries(
      ['DocDb', 'GcpMySQL', 'Kafka', 'MicrosoftSqlServer', 'MongoDb', 'Oracle', 'Redis', 'Redshift', 'S3'].map(
        (engine) => [`AWS::DMS::Endpoint ${engine}Settings`, ['Tags']]
      )
    ),
  };

  it('each row excepts exactly the siblings measured beside it', () => {
    const table = Object.fromEntries(
      [...writeOnlyKeysKeptWhenOmittedTable()].flatMap(([type, t]) =>
        [...t.everyKeyExcept].map(([key, except]) => [`${type} ${key}`, [...except].sort()])
      )
    );
    expect(table).toEqual(
      Object.fromEntries(Object.entries(MEASURED_EXCEPT).map(([k, v]) => [k, [...v].sort()]))
    );
  });

  it.each(EVERY_KEY_ROWS)(
    '%s: an unchanged %s is re-added beside any unmeasured sibling change',
    (type, key) => {
      const base = { [key]: { V: 1 }, CdkdSibling: 'a' };
      expect(kept(type, { ...base, CdkdSibling: 'b' }, base)).not.toContain(key);
      expect(kept(type, base, base)).toContain(key);
    }
  );

  it('a Fargate environment omits ComputeResources only beside a State change', () => {
    const type = 'AWS::Batch::ComputeEnvironment';
    const base = { State: 'ENABLED', ComputeResources: { Type: 'FARGATE', UpdateToLatestImageVersion: true } };
    expect(kept(type, { ...base, State: 'DISABLED' }, base)).toEqual(['ComputeResources']);
    expect(kept(type, { ...base, ServiceRole: 'arn:r2' }, { ...base, ServiceRole: 'arn:r1' })).toEqual([]);
  });

  it('a global table: WriteProvisioned / GSIs stay out beside a changed Replicas, not beside a changed GSI list', () => {
    const type = 'AWS::DynamoDB::GlobalTable';
    const seed = { WriteCapacityAutoScalingSettings: { MinCapacity: 1, MaxCapacity: 2, SeedCapacity: 1 } };
    const base = {
      WriteProvisionedThroughputSettings: seed,
      GlobalSecondaryIndexes: [{ IndexName: 'gsi1', WriteProvisionedThroughputSettings: seed }],
      Replicas: [{ Region: 'us-east-1', Tags: [{ Key: 't', Value: 'a' }] }],
    };
    const tagged = { ...base, Replicas: [{ Region: 'us-east-1', Tags: [{ Key: 't', Value: 'b' }] }] };
    expect(kept(type, tagged, base)).toEqual([
      'GlobalSecondaryIndexes',
      'Replicas',
      'WriteProvisionedThroughputSettings',
    ]);
    const moreGsi = { ...base, GlobalSecondaryIndexes: [...base.GlobalSecondaryIndexes, { IndexName: 'gsi2' }] };
    // The changed list goes out, and the unchanged WriteProvisioned with it.
    expect(kept(type, moreGsi, base)).toEqual([]);
    expect(kept(type, { ...base, SSESpecification: { SSEEnabled: true } }, base)).toEqual([]);
  });

  it('an EFS One Zone replica stays out beside each measured sibling, not beside another', () => {
    const type = 'AWS::EFS::FileSystem';
    const base = {
      ReplicationConfiguration: { Destinations: [{ Region: 'us-west-2', AvailabilityZoneName: 'us-west-2a' }] },
      FileSystemTags: [{ Key: 't', Value: 'a' }],
      ProvisionedThroughputInMibps: 1,
    };
    for (const [key, value] of [
      ['FileSystemTags', [{ Key: 't', Value: 'b' }]],
      ['LifecyclePolicies', [{ TransitionToIA: 'AFTER_30_DAYS' }]],
      ['BackupPolicy', { Status: 'DISABLED' }],
      ['ThroughputMode', 'elastic'],
      ['FileSystemPolicy', { Version: '2012-10-17', Statement: [] }],
      ['FileSystemProtection', { ReplicationOverwriteProtection: 'ENABLED' }],
    ] as const) {
      expect(kept(type, { ...base, [key]: value }, base)).toEqual(['ReplicationConfiguration']);
    }
    expect(kept(type, { ...base, ProvisionedThroughputInMibps: 2 }, base)).toEqual([]);
    // Measured re-sent beside it.
    const bypass = { ...base, BypassPolicyLockoutSafetyCheck: true };
    expect(kept(type, bypass, bypass)).toEqual(['ReplicationConfiguration']);
  });

  it('an OpenSearch Serverless index keeps a RefreshInterval out beside a Mappings change (its re-send is refused)', () => {
    const type = 'AWS::OpenSearchServerless::Index';
    const base = {
      CollectionEndpoint: 'https://c.us-east-1.aoss.amazonaws.com',
      IndexName: 'i',
      Settings: { Index: { RefreshInterval: '10s' } },
      Mappings: { Properties: { f1: { Type: 'text' } } },
    };
    const more = { ...base, Mappings: { Properties: { f1: { Type: 'text' }, f2: { Type: 'keyword' } } } };
    expect(kept(type, more, base)).toEqual(['Settings']);
    expect(kept(type, { ...base, IndexName: 'j' }, base)).toEqual([]);
  });

  it('an FSx ONTAP location keeps an SMB Protocol out beside a Subdirectory change (its re-send rewrites the secret)', () => {
    const type = 'AWS::DataSync::LocationFSxONTAP';
    const base = {
      StorageVirtualMachineArn: 'arn:svm',
      SecurityGroupArns: ['arn:sg'],
      Protocol: { SMB: { User: 'u', Domain: 'd', Password: 'p', MountOptions: { Version: 'SMB3' } } },
      Subdirectory: '/vol1',
      Tags: [{ Key: 't', Value: 'a' }],
    };
    expect(kept(type, { ...base, Tags: [{ Key: 't', Value: 'b' }] }, base)).toEqual(['Protocol']);
    expect(kept(type, { ...base, Subdirectory: '/vol1/x' }, base)).toEqual(['Protocol']);
    // A changed Protocol goes out whole.
    const other = { ...base, Protocol: { SMB: { ...base.Protocol.SMB, User: 'v' } } };
    expect(kept(type, other, base)).toEqual(['Protocol']);
  });

  it('an on-premises MediaLive input keeps Destinations out beside a Name or security group change (its re-send calls UpdateInput)', () => {
    const type = 'AWS::MediaLive::Input';
    const base = {
      Name: 'n',
      Type: 'RTP_PUSH',
      InputNetworkLocation: 'ON_PREMISES',
      Destinations: [{ Network: 'net', StaticIpAddress: '10.99.0.10', NetworkRoutes: [] }],
      Tags: { t: 'a' },
    };
    expect(kept(type, { ...base, Tags: { t: 'b' } }, base)).toEqual(['Destinations']);
    expect(kept(type, { ...base, Name: 'm' }, base)).toEqual(['Destinations']);
    const isg = { ...base, InputSecurityGroups: ['1'] };
    expect(kept(type, { ...base, InputSecurityGroups: ['1', '2'] }, isg)).toEqual(['Destinations']);
    // Never measured beside it: a RoleArn change re-adds it.
    expect(kept(type, { ...base, RoleArn: 'arn:r' }, base)).toEqual([]);
  });

  it('an express configuration keeps S3-table LoggingConfiguration out beside a ConfigParameters change', () => {
    const type = 'AWS::RedshiftServerless::ExpressConfiguration';
    const logging = { LogDestinationType: 's3table', S3TableAction: 'Enable', S3TableNames: ['all'] };
    const param = (v: string) => [{ ParameterKey: 'max_query_execution_time', ParameterValue: v }];
    const base = { LoggingConfiguration: logging, ConfigParameters: param('14400') };
    expect(kept(type, { ...base, ConfigParameters: param('14000') }, base)).toEqual(['LoggingConfiguration']);
    // A MaxCapacity change was never measured alone: it re-adds the logging.
    expect(kept(type, { ...base, MaxCapacity: 64 }, base)).toEqual([]);
  });

  it('an LDAP broker keeps LdapServerMetadata out beside each measured sibling (its re-send reboots the broker)', () => {
    const type = 'AWS::AmazonMQ::Broker';
    const base = {
      BrokerName: 'b',
      EngineType: 'ACTIVEMQ',
      EngineVersion: '5.18',
      HostInstanceType: 'mq.t3.micro',
      DeploymentMode: 'SINGLE_INSTANCE',
      AuthenticationStrategy: 'LDAP',
      LdapServerMetadata: { Hosts: ['10.0.0.1'], ServiceAccountUsername: 'u', ServiceAccountPassword: 'p' },
      Tags: [{ Key: 't', Value: 'a' }],
    };
    expect(kept(type, { ...base, Tags: [{ Key: 't', Value: 'b' }] }, base)).toContain('LdapServerMetadata');
    expect(kept(type, { ...base, HostInstanceType: 'mq.m5.large' }, base)).toContain('LdapServerMetadata');
    expect(kept(type, { ...base, EngineVersion: '5.19' }, base)).toContain('LdapServerMetadata');
    // Never measured beside it: an AutoMinorVersionUpgrade change re-adds it.
    expect(kept(type, { ...base, AutoMinorVersionUpgrade: false }, base)).not.toContain('LdapServerMetadata');
  });

  it('a bucket keeps MetadataConfiguration out beside each measured sibling (its re-send is refused)', () => {
    const type = 'AWS::S3::Bucket';
    const enc = { SseAlgorithm: 'AES256' };
    const base = {
      BucketName: 'b',
      MetadataConfiguration: { JournalTableConfiguration: { RecordExpiration: { Expiration: 'DISABLED' }, EncryptionConfiguration: enc } },
      Tags: [{ Key: 't', Value: 'a' }],
    };
    for (const [key, value] of [
      ['Tags', [{ Key: 't', Value: 'b' }]],
      ['VersioningConfiguration', { Status: 'Enabled' }],
      ['PublicAccessBlockConfiguration', { BlockPublicAcls: true }],
      ['BucketEncryption', { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: enc }] }],
    ] as const) {
      expect(kept(type, { ...base, [key]: value }, base)).toEqual(['MetadataConfiguration']);
    }
    // Measured apart: a lifecycle change goes out, the metadata stays out.
    const rules = { Rules: [{ Status: 'Enabled', ExpirationInDays: 1 }] };
    expect(kept(type, { ...base, LifecycleConfiguration: rules }, base)).toContain('MetadataConfiguration');
    // Never measured beside it: a CorsConfiguration change re-adds it.
    expect(kept(type, { ...base, CorsConfiguration: { CorsRules: [] } }, base)).toEqual([]);
  });

  it('a heterogeneous inference component keeps RuntimeConfig and Specifications out beside each other (their re-send redeploys)', () => {
    const type = 'AWS::SageMaker::InferenceComponent';
    const spec = (mem: number) => [
      {
        InstanceType: 'ml.m5.large',
        Container: { Image: 'i:v1' },
        ComputeResourceRequirements: { NumberOfCpuCoresRequired: 0.5, MinMemoryRequiredInMb: mem },
      },
    ];
    const base = {
      EndpointName: 'e',
      VariantName: 'v',
      InferenceComponentName: 'c',
      Specifications: spec(512),
      RuntimeConfig: { CopyCount: 1 },
      Tags: [{ Key: 't', Value: 'a' }],
    };
    expect(kept(type, { ...base, Tags: [{ Key: 't', Value: 'b' }] }, base)).toEqual(['RuntimeConfig', 'Specifications']);
    // The changed key goes out; the other one stays out.
    expect(kept(type, { ...base, RuntimeConfig: { CopyCount: 2 } }, base)).toEqual(['RuntimeConfig', 'Specifications']);
    expect(kept(type, { ...base, Specifications: spec(640) }, base)).toEqual(['RuntimeConfig', 'Specifications']);
    // Never measured: a VariantName change re-adds both.
    expect(kept(type, { ...base, VariantName: 'w' }, base)).toEqual([]);
    // A singular Specification, of any shape, omits nothing: the rows were
    // measured on a heterogeneous component only.
    const tagB = [{ Key: 't', Value: 'b' }];
    const singular = { ...base, Specification: spec(512)[0] };
    expect(kept(type, { ...singular, Tags: tagB }, singular)).toEqual([]);
    const { Specifications: _unused, ...noPlural } = base;
    const byModel = {
      ...noPlural,
      Specification: { ModelName: 'm', ComputeResourceRequirements: { MinMemoryRequiredInMb: 512 } },
    };
    // Without a write-only member it is not re-sent, so the update passes
    // the keys it does send (as update.ts does): the guard must still hold.
    const sent = new Set([...writeOnlyOf(type)].filter((k) => k !== 'Specification'));
    expect([...getWriteOnlyKeysKeptWhenOmitted(type, { ...byModel, Tags: tagB }, byModel, sent)]).toEqual([]);
    expect([...getWriteOnlyKeysKeptWhenOmittedOnRevert(type, byModel, {}, new Set(['Tags']), sent)]).toEqual([]);
  });

  it('drift --revert: only a drifted sibling re-adds the key', () => {
    const declared = { DkimSigningAttributes: DKIM, Tags: TAGS_A, FeedbackAttributes: { EmailForwardingEnabled: true } };
    const revert = (changed: string[]): string[] =>
      [
        ...getWriteOnlyKeysKeptWhenOmittedOnRevert(SES, declared, {}, new Set(changed), writeOnlyOf(SES)),
      ].sort();
    expect(revert(['Tags'])).toEqual(['DkimSigningAttributes']);
    expect(revert(['FeedbackAttributes'])).toEqual([]);
  });
});

/**
 * What the #8485 rows were measured against, pinned: a schema refresh adding a
 * nested write-only member under a row key, or a top-level key to a type whose
 * row names its siblings, fails here until someone re-measures.
 */
describe('the #8485 rows against the committed schema snapshot', () => {
  const NESTED_MEMBERS: ReadonlyArray<readonly [string, string]> = [
    ['AWS::AmazonMQ::Broker LdapServerMetadata', 'ServiceAccountPassword'],
    ['AWS::Backup::BackupVault LockConfiguration', 'ChangeableForDays'],
    ['AWS::Batch::ComputeEnvironment ComputeResources', 'UpdateToLatestImageVersion'],
    ['AWS::Cassandra::Keyspace ReplicationSpecification', 'RegionList'],
    ['AWS::DMS::Endpoint DocDbSettings', 'SecretsManagerSecretId'],
    ['AWS::DSQL::Cluster MultiRegionProperties', 'MultiRegionEnabled'],
    ['AWS::DMS::Endpoint GcpMySQLSettings', 'Password'],
    ['AWS::DMS::Endpoint KafkaSettings', 'SaslPassword,SslClientKeyPassword'],
    ['AWS::DMS::Endpoint MicrosoftSqlServerSettings', 'Password'],
    ['AWS::DMS::Endpoint MongoDbSettings', 'Password'],
    ['AWS::DMS::Endpoint OracleSettings', 'AsmPassword,SecurityDbEncryption,SecurityDbEncryptionName'],
    ['AWS::DMS::Endpoint RedisSettings', 'AuthPassword'],
    ['AWS::DMS::Endpoint S3Settings', 'ServerSideEncryptionKmsKeyId'],
    [
      'AWS::OpenSearchService::Domain AdvancedSecurityOptions',
      'JWTOptions.PublicKey,MasterUserOptions,SAMLOptions.MasterBackendRole,SAMLOptions.MasterUserName',
    ],
    [
      'AWS::S3::Bucket LifecycleConfiguration',
      'Rules.*.ExpiredObjectDeleteMarker,Rules.*.NoncurrentVersionExpirationInDays,Rules.*.NoncurrentVersionTransition,Rules.*.Transition',
    ],
    ['AWS::SES::EmailIdentity DkimSigningAttributes', 'DomainSigningPrivateKey,DomainSigningSelector'],
    [
      'AWS::DynamoDB::GlobalTable GlobalSecondaryIndexes',
      '*.WriteProvisionedThroughputSettings.WriteCapacityAutoScalingSettings.SeedCapacity',
    ],
    [
      'AWS::DynamoDB::GlobalTable Replicas',
      '*.GlobalSecondaryIndexes.*.ReadProvisionedThroughputSettings.ReadCapacityAutoScalingSettings.SeedCapacity,*.ReadProvisionedThroughputSettings.ReadCapacityAutoScalingSettings.SeedCapacity',
    ],
    [
      'AWS::DynamoDB::GlobalTable WriteProvisionedThroughputSettings',
      'WriteCapacityAutoScalingSettings.SeedCapacity',
    ],
    ['AWS::EC2::SecurityGroup SecurityGroupIngress', '*.SourceSecurityGroupName'],
    [
      'AWS::EFS::FileSystem ReplicationConfiguration',
      'Destinations.*.AvailabilityZoneName,Destinations.*.KmsKeyId',
    ],
    ['AWS::Elasticsearch::Domain AdvancedSecurityOptions', 'MasterUserOptions'],
    ['AWS::S3::Bucket ReplicationConfiguration', 'Rules.*.Prefix'],
    [
      'AWS::S3::Bucket MetadataConfiguration',
      'AnnotationTableConfiguration.EncryptionConfiguration,InventoryTableConfiguration.EncryptionConfiguration,JournalTableConfiguration.EncryptionConfiguration',
    ],
    ['AWS::DMS::Endpoint RedshiftSettings', 'ServerSideEncryptionKmsKeyId,TruncateColumns'],
    ['AWS::Connect::Workspace Media', '*.Source'],
    ['AWS::DataSync::LocationFSxONTAP Protocol', 'SMB.Password'],
    ['AWS::MediaLive::Input Destinations', '*.StaticIpAddress'],
    [
      'AWS::RedshiftServerless::ExpressConfiguration LoggingConfiguration',
      'LogDestinationType,S3TableAction,S3TableGranularity,S3TableKmsKeyId,S3TableNames',
    ],
    ['AWS::OpenSearchServerless::Index Settings', 'Index.KnnAlgoParamEfSearch,Index.RefreshInterval'],
    ['AWS::SageMaker::InferenceComponent RuntimeConfig', 'CopyCount'],
    ['AWS::SageMaker::InferenceComponent Specifications', '*.Container.Image,*.DataCacheConfig'],
    ['AWS::EC2::VPNConnection VpnTunnelOptionsSpecifications', '*.PreSharedKey'],
    [
      'AWS::KinesisAnalyticsV2::Application ApplicationConfiguration',
      'ApplicationCodeConfiguration.CodeContent.ZipFileContent,EnvironmentProperties',
    ],
    ['AWS::Lambda::Function Code', 'ImageUri,S3Bucket,S3Key,S3ObjectStorageMode,S3ObjectVersion,SourceKMSKeyArn,ZipFile'],
    ['AWS::Synthetics::Canary Code', 'S3Bucket,S3Key,S3ObjectVersion,Script'],
    ['AWS::Synthetics::Canary RunConfig', 'EnvironmentVariables'],
  ];

  it('pins every row or measured-beside key write-only only through a nested member', () => {
    const nestedOnlyRowKeys = [...writeOnlyKeysKeptWhenOmittedTable()].flatMap(([type, t]) =>
      [...new Set([...t.row, ...t.measuredBeside])]
        .filter((key) => {
          const paths = (WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).filter((p) => p[0] === key);
          return paths.length > 0 && paths.every((p) => p.length > 1);
        })
        .map((key) => `${type} ${key}`)
    );
    expect(nestedOnlyRowKeys.sort()).toEqual(NESTED_MEMBERS.map(([pair]) => pair).sort());
  });

  it.each(NESTED_MEMBERS)('%s holds exactly the write-only members %s', (pair, members) => {
    const [type, key] = pair.split(' ') as [string, string];
    const paths = (WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? [])
      .filter((p) => p[0] === key)
      .map((p) => p.slice(1).join('.'))
      .sort();
    expect(paths.join(',')).toBe(members);
  });

  it('a keyspace has exactly the top-level keys its named-sibling row was measured beside', () => {
    const fixture = JSON.parse(
      readFileSync('tests/fixtures/cfn-registry-top-level-properties.json', 'utf8')
    ) as { types: Record<string, string[][]> };
    const keys = fixture.types['AWS::Cassandra::Keyspace']!.map((p) => p.join('.')).sort();
    // Tags measured; KeyspaceName create-only; ClientSideTimestampsEnabled measured beside.
    expect(keys).toEqual(['ClientSideTimestampsEnabled', 'KeyspaceName', 'ReplicationSpecification', 'Tags']);
  });
});
