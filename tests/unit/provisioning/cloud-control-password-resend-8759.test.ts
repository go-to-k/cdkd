import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockCloudFormationSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: vi.fn().mockResolvedValue('us-east-1') },
    },
    cloudFormation: { send: mockCloudFormationSend },
    dynamoDB: { send: vi.fn() },
    apiGateway: { send: vi.fn() },
    cloudFront: { send: vi.fn() },
    lambda: { send: vi.fn() },
    eventBridge: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';

/**
 * go-to-k/cdkd#8759, measured with CloudTrail (us-east-1): a tags-only Cloud
 * Control update must not re-send a DocDB cluster's unchanged
 * `MasterUserPassword` (ModifyDBCluster reset it to the same value). A
 * Lightsail database's `RotateMasterUserPassword` and
 * `RelationalDatabaseParameters` stay re-sent: CloudFormation's own tags-only
 * update rotated and re-applied them too. A Timestream InfluxDB `Password` is
 * create-only and never re-sent unchanged.
 */

type PatchOp = { op: string; path: string; value?: unknown };

/** The types' top-level write-only keys (the committed schema snapshot). */
const WRITE_ONLY: Record<string, string[]> = {
  'AWS::DocDB::DBCluster': [
    'ManageMasterUserPassword',
    'MasterUserPassword',
    'RestoreToTime',
    'RestoreType',
    'RotateMasterUserPassword',
    'SnapshotIdentifier',
    'SourceDBClusterIdentifier',
    'UseLatestRestorableTime',
  ],
  'AWS::Lightsail::Database': [
    'MasterUserPassword',
    'RelationalDatabaseParameters',
    'RotateMasterUserPassword',
  ],
  'AWS::Timestream::InfluxDBInstance': ['Bucket', 'Organization', 'Password', 'Username'],
  'AWS::Timestream::InfluxDBCluster': ['Bucket', 'Organization', 'Password', 'Username'],
};

function sentPatch(): PatchOp[] {
  const call = mockCloudControlSend.mock.calls.find(
    (c) => c[0]?.constructor?.name === 'UpdateResourceCommand'
  );
  expect(call).toBeDefined();
  return JSON.parse(
    (call![0] as { input: { PatchDocument: string } }).input.PatchDocument
  ) as PatchOp[];
}

const TAGS_A = [{ Key: 'k', Value: 'a' }];
const TAGS_B = [{ Key: 'k', Value: 'b' }];
const PARAMS = [{ ParameterName: 'auto_increment_increment', ParameterValue: '1' }];

describe('CloudControlProvider update: unchanged write-only passwords (go-to-k/cdkd#8759)', () => {
  let provider: CloudControlProvider;
  let type = '';

  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'UpdateResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({
          ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'id-1' },
        });
      }
      return Promise.resolve({});
    });
    mockCloudFormationSend.mockImplementation(() =>
      Promise.resolve({
        Schema: JSON.stringify({
          writeOnlyProperties: WRITE_ONLY[type]!.map((p) => `/properties/${p}`),
          // The registry schema's create-only keys that are also write-only.
          ...(type.startsWith('AWS::Timestream::') && {
            createOnlyProperties: WRITE_ONLY[type]!.map((p) => `/properties/${p}`),
          }),
        }),
      })
    );
    provider = new CloudControlProvider();
  });

  type Bag = Record<string, unknown>;
  const update = (t: string, desired: Bag, previous: Bag) => {
    type = t;
    return provider.update('Res', 'id-1', t, desired, previous);
  };

  it("leaves a DocDB cluster's unchanged MasterUserPassword out of a tags change", async () => {
    const base = { MasterUsername: 'dbadmin', MasterUserPassword: 'pw' };
    await update('AWS::DocDB::DBCluster', { ...base, Tags: TAGS_B }, { ...base, Tags: TAGS_A });
    expect(sentPatch()).toEqual([{ op: 'add', path: '/Tags', value: TAGS_B }]);
  });

  it("still sends a DocDB cluster's changed MasterUserPassword", async () => {
    await update(
      'AWS::DocDB::DBCluster',
      { MasterUsername: 'dbadmin', MasterUserPassword: 'new' },
      { MasterUsername: 'dbadmin', MasterUserPassword: 'old' }
    );
    expect(sentPatch()).toEqual([{ op: 'add', path: '/MasterUserPassword', value: 'new' }]);
  });

  it("re-sends a DocDB cluster's unchanged MasterUserPassword when ManageMasterUserPassword changes", async () => {
    const base = { MasterUsername: 'dbadmin', MasterUserPassword: 'pw' };
    // The write-only removal itself has no op Cloud Control can apply.
    await update('AWS::DocDB::DBCluster', base, { ...base, ManageMasterUserPassword: false });
    expect(sentPatch().map((op) => op.path)).toEqual(['/MasterUserPassword']);
  });

  it("removes a DocDB cluster's read-back MasterUserSecretKmsKeyId beside a re-sent rotation", async () => {
    const kms = 'arn:aws:kms:us-east-1:111111111111:key/k';
    const base = mockCloudControlSend.getMockImplementation()!;
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'GetResourceCommand'
        ? Promise.resolve({
            ResourceDescription: {
              Identifier: 'id-1',
              Properties: JSON.stringify({
                MasterUsername: 'dbadmin',
                MasterUserSecretKmsKeyId: kms,
              }),
            },
          })
        : base(cmd)
    );
    const managed = {
      MasterUsername: 'dbadmin',
      ManageMasterUserPassword: true,
      RotateMasterUserPassword: true,
    };
    const type = 'AWS::DocDB::DBCluster';
    await update(type, { ...managed, Tags: TAGS_B }, { ...managed, Tags: TAGS_A });
    expect(sentPatch().map((op) => `${op.op} ${op.path}`).sort()).toEqual([
      'add /ManageMasterUserPassword',
      'add /RotateMasterUserPassword',
      'add /Tags',
      'remove /MasterUserSecretKmsKeyId',
    ]);
  });

  it("re-sends a Lightsail database's unchanged rotation and parameters, as CloudFormation applies them", async () => {
    // CloudFormation's tags-only update rotated a declared rotation (#8759), so
    // the re-send is parity; Lightsail ignores an unchanged password.
    const rotating = {
      RelationalDatabaseName: 'db',
      RotateMasterUserPassword: true,
      RelationalDatabaseParameters: PARAMS,
    };
    const type = 'AWS::Lightsail::Database';
    await update(type, { ...rotating, Tags: TAGS_B }, { ...rotating, Tags: TAGS_A });
    expect(sentPatch().map((op) => op.path).sort()).toEqual([
      '/RelationalDatabaseParameters',
      '/RotateMasterUserPassword',
      '/Tags',
    ]);
  });

  it.each(['AWS::Timestream::InfluxDBInstance', 'AWS::Timestream::InfluxDBCluster'])(
    "never re-sends a %s's unchanged create-only Password",
    async (t) => {
      const base = {
        Name: 'influx',
        Username: 'admin',
        Password: 'pw',
        Organization: 'o',
        Bucket: 'b',
      };
      await update(t, { ...base, Tags: TAGS_B }, { ...base, Tags: TAGS_A });
      expect(sentPatch()).toEqual([{ op: 'add', path: '/Tags', value: TAGS_B }]);
    }
  );
});
