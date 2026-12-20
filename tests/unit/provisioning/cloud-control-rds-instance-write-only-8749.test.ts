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
 * go-to-k/cdkd#8749 (and the patch half of #8748): a Cloud Control update of
 * an `AWS::RDS::DBInstance` must not re-add an unchanged replica source,
 * restore input, master password, authentication type or processor-features
 * switch. The handler reads the first two as an immutable change ("Resource
 * is immutable") and acts on the rest (measured, us-east-1).
 */

type PatchOp = { op: string; path: string; value?: unknown };

const TYPE = 'AWS::RDS::DBInstance';
// The type's top-level write-only keys (the committed schema snapshot).
const WRITE_ONLY = [
  'AllowMajorVersionUpgrade',
  'ApplyImmediately',
  'AutomaticBackupReplicationKmsKeyId',
  'CertificateRotationRestart',
  'DBSnapshotIdentifier',
  'DeleteAutomatedBackups',
  'MasterUserAuthenticationType',
  'MasterUserPassword',
  'RestoreTime',
  'SourceDBInstanceAutomatedBackupsArn',
  'SourceDBInstanceIdentifier',
  'SourceDbiResourceId',
  'SourceRegion',
  'TdeCredentialPassword',
  'UseDefaultProcessorFeatures',
  'UseLatestRestorableTime',
];

function wireUpdateSuccess(): void {
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    if (name === 'UpdateResourceCommand') {
      return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-update' } });
    }
    if (name === 'GetResourceRequestStatusCommand') {
      return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'db-1' } });
    }
    return Promise.resolve({});
  });
}

/** A sleep that moves `Date.now` on, so the update confirmation's stable window passes. */
function advanceClockOnSleep(provider: CloudControlProvider): void {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.spyOn(provider, 'sleep').mockImplementation((ms: number) => {
    now += ms;
    return Promise.resolve();
  });
}

/** Answer every read with `model`, the instance as AWS holds it after the update. */
function wireModel(model: Record<string, unknown>): void {
  const base = mockCloudControlSend.getMockImplementation()!;
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) =>
    cmd.constructor.name === 'GetResourceCommand'
      ? Promise.resolve({
          ResourceDescription: { Identifier: 'db-1', Properties: JSON.stringify(model) },
        })
      : base(cmd)
  );
}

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

describe('CloudControlProvider update of an RDS DB instance (go-to-k/cdkd#8749)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    wireUpdateSuccess();
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({
        writeOnlyProperties: WRITE_ONLY.map((p) => `/properties/${p}`),
      }),
    });
    provider = new CloudControlProvider();
  });

  const update = (desired: Record<string, unknown>, previous: Record<string, unknown>) =>
    provider.update('Db', 'db-1', TYPE, desired, previous);

  const replica = {
    SourceDBInstanceIdentifier: 'src-1',
    DBInstanceClass: 'db.m5.large',
    LicenseModel: 'bring-your-own-license',
  };

  it("removes a replica's ReplicaMode without re-adding its unchanged source", async () => {
    await update(replica, { ...replica, ReplicaMode: 'mounted' });
    expect(sentPatch()).toEqual([{ op: 'remove', path: '/ReplicaMode' }]);
  });

  it("changes a replica's tags without re-adding its unchanged source", async () => {
    await update({ ...replica, Tags: TAGS_B }, { ...replica, Tags: TAGS_A });
    expect(sentPatch()).toEqual([{ op: 'add', path: '/Tags', value: TAGS_B }]);
  });

  it('keeps every unchanged restore input out of a tags change', async () => {
    for (const restore of [
      { DBSnapshotIdentifier: 'snap-1' },
      { SourceDBInstanceIdentifier: 'src-1', RestoreTime: '2026-12-01T00:00:00Z' },
      { SourceDBInstanceIdentifier: 'src-1', UseLatestRestorableTime: true },
      { SourceDBInstanceAutomatedBackupsArn: 'arn:aws:rds:us-east-1:111:auto-backup:x' },
      { SourceDbiResourceId: 'db-ABC', UseLatestRestorableTime: true },
    ]) {
      mockCloudControlSend.mockClear();
      const base = { DBInstanceClass: 'db.t3.micro', ...restore };
      await update({ ...base, Tags: TAGS_B }, { ...base, Tags: TAGS_A });
      expect(sentPatch()).toEqual([{ op: 'add', path: '/Tags', value: TAGS_B }]);
    }
  });

  it('keeps an unchanged DBSnapshotIdentifier out beside a password change, a secret reference included', async () => {
    const restored = { DBSnapshotIdentifier: 'snap-1', MasterUsername: 'dbadmin' };
    await update(
      { ...restored, MasterUserPassword: 'resolved-pw' },
      { ...restored, MasterUserPassword: '{{resolve:secretsmanager:arn:seed:SecretString:::}}' }
    );
    expect(sentPatch()).toEqual([{ op: 'add', path: '/MasterUserPassword', value: 'resolved-pw' }]);
  });

  it('removes AdditionalStorageVolumes without re-adding the unchanged master password (#8748)', async () => {
    const base = {
      Engine: 'sqlserver-se',
      MasterUsername: 'dbadmin',
      MasterUserPassword: 'Throwaway-pw-0001',
    };
    await update(base, {
      ...base,
      AdditionalStorageVolumes: [{ VolumeName: 'rdsdbdata2', AllocatedStorage: 20 }],
    });
    expect(sentPatch()).toEqual([{ op: 'remove', path: '/AdditionalStorageVolumes' }]);
  });

  it("leaves an Aurora cluster's unchanged MasterUserPassword out of a tags change", async () => {
    const base = { Engine: 'aurora-mysql', MasterUsername: 'dbadmin', MasterUserPassword: 'pw' };
    await provider.update('Cluster', 'cl-1', 'AWS::RDS::DBCluster', { ...base, Tags: TAGS_B }, {
      ...base,
      Tags: TAGS_A,
    });
    expect(sentPatch()).toEqual([{ op: 'add', path: '/Tags', value: TAGS_B }]);
  });

  it('still sends a changed master password', async () => {
    await update(
      { MasterUsername: 'dbadmin', MasterUserPassword: 'new-pw' },
      { MasterUsername: 'dbadmin', MasterUserPassword: 'old-pw' }
    );
    expect(sentPatch()).toEqual([{ op: 'add', path: '/MasterUserPassword', value: 'new-pw' }]);
  });

  it('re-adds the unchanged password beside a changed authentication type, which travel together', async () => {
    const base = { MasterUsername: 'dbadmin', MasterUserPassword: 'pw' };
    await update(
      { ...base, MasterUserAuthenticationType: 'iam-db-auth' },
      { ...base, MasterUserAuthenticationType: 'password' }
    );
    expect(sentPatch()).toEqual(
      expect.arrayContaining([
        { op: 'add', path: '/MasterUserAuthenticationType', value: 'iam-db-auth' },
        { op: 'add', path: '/MasterUserPassword', value: 'pw' },
      ])
    );
  });

  it('re-adds the unchanged UseDefaultProcessorFeatures beside a class change only', async () => {
    const base = { UseDefaultProcessorFeatures: true, Engine: 'oracle-ee' };
    await update(
      { ...base, DBInstanceClass: 'db.m5.xlarge' },
      { ...base, DBInstanceClass: 'db.m5.large' }
    );
    expect(sentPatch().map((op) => op.path).sort()).toEqual([
      '/DBInstanceClass',
      '/UseDefaultProcessorFeatures',
    ]);
    mockCloudControlSend.mockClear();
    await update({ ...base, Tags: TAGS_B }, { ...base, Tags: TAGS_A });
    expect(sentPatch()).toEqual([{ op: 'add', path: '/Tags', value: TAGS_B }]);
  });

  it("drops an old record's unsettled mark on an unchanged replica source, which no update applies", async () => {
    advanceClockOnSleep(provider);
    wireModel({ DBInstanceClass: 'db.m5.large', LicenseModel: 'bring-your-own-license' });
    await provider.update('Db', 'db-1', TYPE, replica, { ...replica, ReplicaMode: 'mounted' }, {
      unsettledProperties: new Set(['SourceDBInstanceIdentifier', 'ReplicaMode']),
    });
    expect(sentPatch()).toEqual([{ op: 'remove', path: '/ReplicaMode' }]);
  });

  it('still re-sends an unsettled master password, which a failed update may have applied', async () => {
    advanceClockOnSleep(provider);
    wireModel({ MasterUsername: 'dbadmin', Tags: TAGS_B });
    const base = { MasterUsername: 'dbadmin', MasterUserPassword: 'pw' };
    await provider.update('Db', 'db-1', TYPE, { ...base, Tags: TAGS_B }, { ...base, Tags: TAGS_A }, {
      unsettledProperties: new Set(['MasterUserPassword', 'SourceDBInstanceIdentifier']),
    });
    expect(sentPatch().map((op) => op.path).sort()).toEqual(['/MasterUserPassword', '/Tags']);
  });

  it.each([
    ['TdeCredentialPassword', 'tde'],
    ['AutomaticBackupReplicationKmsKeyId', 'arn:aws:kms:us-west-2:111:key/k'],
  ])(
    'beside an unmeasured %s, re-sends the other write-only keys but never a create input',
    async (key, value) => {
      // Never measured beside an omitted key: the row omits nothing (#8085)
      // but the keys no update applies (#8749).
      const base = { ...replica, MasterUserPassword: 'pw', [key]: value };
      await update({ ...base, Tags: TAGS_B }, { ...base, Tags: TAGS_A });
      expect(sentPatch().map((op) => op.path).sort()).toEqual(
        ['/MasterUserPassword', '/Tags', `/${key}`].sort()
      );
    }
  );
});
