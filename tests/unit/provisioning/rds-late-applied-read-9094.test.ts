// An RDS instance shows the values an update replaces until RDS applied it, and the new ones under
// `PendingModifiedValues` (#9094).
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const send = vi.fn();
vi.mock('@aws-sdk/client-rds', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-rds')>()),
  RDSClient: vi.fn(() => ({ send, config: { region: () => Promise.resolve('us-east-1') } })),
}));
vi.mock('@aws-sdk/client-docdb', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-docdb')>()),
  DocDBClient: vi.fn(() => ({ send, config: { region: () => Promise.resolve('us-east-1') } })),
}));
vi.mock('@aws-sdk/client-neptune', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-neptune')>()),
  NeptuneClient: vi.fn(() => ({ send, config: { region: () => Promise.resolve('us-east-1') } })),
}));

import { DocDBProvider } from '../../../src/provisioning/providers/docdb-provider.js';
import { NeptuneProvider } from '../../../src/provisioning/providers/neptune-provider.js';
import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const INSTANCE = 'AWS::RDS::DBInstance';
const CLUSTER = 'AWS::RDS::DBCluster';
const NAMES = new Set(['DBInstanceClass', 'StorageType']);

const live = {
  DBInstanceIdentifier: 'db',
  DBInstanceStatus: 'modifying',
  DBInstanceClass: 'db.t4g.micro',
  StorageType: 'gp2',
  StorageThroughput: 0,
  AvailabilityZone: 'us-east-1a',
};
const pending = {
  DBInstanceClass: 'db.t4g.small',
  StorageType: 'gp3',
  Iops: 3000,
  StorageThroughput: 125,
};

function answers(instance: Record<string, unknown>, cluster: Record<string, unknown> = {}): void {
  send.mockImplementation(async (command?: { constructor: { name: string } }) => {
    if (command?.constructor.name === 'DescribeDBInstancesCommand') return { DBInstances: [instance] };
    if (command?.constructor.name === 'DescribeDBClustersCommand') return { DBClusters: [cluster] };
    return { TagList: [] };
  });
}

beforeEach(() => send.mockReset());

describe('the read right after an own write', () => {
  const read = (before: object | undefined, after: object, context: object = {}) =>
    new RDSProvider().readCurrentState('db', 'Db', INSTANCE, after as Record<string, unknown>, {
      afterOwnWrite: true,
      ...(before && { previousProperties: before }),
      ...context,
    } as never);
  const micro = { DBInstanceClass: 'db.t4g.micro', StorageType: 'gp2' };
  const small = { DBInstanceClass: 'db.t4g.small', StorageType: 'gp3' };

  it('takes what RDS is about to apply, with the storage values gp3 brings', async () => {
    answers({ ...live, PendingModifiedValues: pending });
    expect(await read(micro, small)).toMatchObject(pending);
  });

  it.each([
    ['BackupRetentionPeriod', 1, 7],
    ['MultiAZ', false, true],
    ['EngineVersion', '8.0.35', '8.0.36'],
    ['LicenseModel', 'license-included', 'bring-your-own-license'],
    ['CACertificateIdentifier', 'rds-ca-2019', 'rds-ca-rsa2048-g1'],
    ['DedicatedLogVolume', false, true],
    ['AllocatedStorage', 20, 40],
  ])('takes the pending %s', async (key, before, after) => {
    answers({ ...live, [key]: before, PendingModifiedValues: { [key]: after } });
    expect(await read({ [key]: before }, { [key]: after })).toMatchObject({ [key]: after });
  });

  it('takes the Iops a larger storage brings', async () => {
    answers({ ...live, AllocatedStorage: 20, PendingModifiedValues: { AllocatedStorage: 400, Iops: 12000 } });
    expect(await read({ AllocatedStorage: 20 }, { AllocatedStorage: 400 })).toMatchObject({ Iops: 12000 });
  });

  it.each([
    ['AWS::Neptune::DBInstance', () => new NeptuneProvider(), 'DBInstanceClass', 'db.t3.medium', 'db.t4g.medium'],
    ['AWS::Neptune::DBCluster', () => new NeptuneProvider(), 'BackupRetentionPeriod', 1, 7],
    ['AWS::DocDB::DBInstance', () => new DocDBProvider(), 'DBInstanceClass', 'db.t3.medium', 'db.t4g.medium'],
  ] as const)('%s takes its pending value too', async (type, provider, key, before, after) => {
    const engine = type.includes('Neptune') ? 'neptune' : 'docdb';
    const shown = { [key]: before, Engine: engine, PendingModifiedValues: { [key]: after } };
    answers({ DBInstanceIdentifier: 'db', ...shown }, { DBClusterIdentifier: 'db', ...shown });
    const readBack = await provider().readCurrentState('db', 'Db', type, { [key]: after }, {
      afterOwnWrite: true,
      previousProperties: { [key]: before },
    } as never);
    expect(readBack).toMatchObject({ [key]: after });
  });

  it('takes a pending value the template declares, which an update sends again after --accept', async () => {
    answers({ ...live, DBInstanceClass: 'db.t4g.small', PendingModifiedValues: { DBInstanceClass: 'db.t4g.micro' } });
    expect(await read(micro, micro)).toMatchObject({ DBInstanceClass: 'db.t4g.micro' });
  });

  it('leaves out a throughput it did not send when only Iops changed', async () => {
    const gp3 = { StorageType: 'gp3', Iops: 3000 };
    answers({ ...live, ...gp3, StorageThroughput: 125, PendingModifiedValues: { Iops: 4000, StorageThroughput: 500 } });
    expect(await read(gp3, { ...gp3, Iops: 4000 })).toMatchObject({ Iops: 4000, StorageThroughput: 125 });
  });

  it('takes the declared backup retention a cluster update sends again', async () => {
    answers({}, { DBClusterIdentifier: 'db', BackupRetentionPeriod: 14, PendingModifiedValues: { BackupRetentionPeriod: 7 } });
    const declared = { BackupRetentionPeriod: 7 };
    const cluster = await new RDSProvider().readCurrentState('db', 'Db', CLUSTER, declared, {
      afterOwnWrite: true,
      previousProperties: declared,
    } as never);
    expect(cluster).toMatchObject(declared);
  });

  it('takes the backup retention cdkd resets on a cluster whose template dropped it', async () => {
    answers({}, {
      DBClusterIdentifier: 'db',
      BackupRetentionPeriod: 7,
      PendingModifiedValues: { BackupRetentionPeriod: 1 },
    });
    const cluster = await new RDSProvider().readCurrentState('db', 'Db', CLUSTER, {}, {
      afterOwnWrite: true,
      previousProperties: { BackupRetentionPeriod: 7 },
    } as never);
    expect(cluster).toMatchObject({ BackupRetentionPeriod: 1 });
  });

  it('leaves out a pending value this update did not send, so drift reports it', async () => {
    answers({
      ...live,
      BackupRetentionPeriod: 1,
      PendingModifiedValues: { DBInstanceClass: 'db.t4g.small', BackupRetentionPeriod: 7 },
    });
    expect(await read(micro, { ...micro, DBInstanceClass: 'db.t4g.small' })).toMatchObject({
      DBInstanceClass: 'db.t4g.small',
      BackupRetentionPeriod: 1,
    });
  });

  it('leaves out a pending value at a property the template dropped, which cdkd does not send', async () => {
    answers({ ...live, BackupRetentionPeriod: 7, PendingModifiedValues: { BackupRetentionPeriod: 14 } });
    expect(await read({ ...micro, BackupRetentionPeriod: 7 }, micro)).toMatchObject({ BackupRetentionPeriod: 7 });
  });

  it.each([
    ['a drift read', { afterOwnWrite: false }, micro],
    ['a read with no earlier properties', {}, undefined],
  ])('leaves every pending value out of %s', async (_label, context, before) => {
    answers({ ...live, PendingModifiedValues: pending });
    const other = await read(before, small, context);
    expect(other).toMatchObject({ DBInstanceClass: 'db.t4g.micro', StorageType: 'gp2', StorageThroughput: 0 });
    expect(other).not.toHaveProperty('Iops');
  });

  it('records no zone for an instance becoming Multi-AZ', async () => {
    answers({ ...live, MultiAZ: false, PendingModifiedValues: { MultiAZ: true } });
    const own = await read(micro, { ...micro, MultiAZ: true });
    expect(own).toMatchObject({ MultiAZ: true });
    expect(own).not.toHaveProperty('AvailabilityZone');
  });
});

describe('a managed master password RDS has yet to give up', () => {
  const secret = { MasterUserSecret: { KmsKeyId: 'key', SecretStatus: 'deleting' } };
  const read = (type: string, before: object, after: object, afterOwnWrite = true) => {
    answers({ ...live, ...secret }, { DBClusterIdentifier: 'db', ...secret });
    return new RDSProvider().readCurrentState('db', 'Db', type, after as Record<string, unknown>, {
      afterOwnWrite,
      previousProperties: before,
    } as never);
  };
  const managed = { ManageMasterUserPassword: true };
  const own = { MasterUserPassword: 'made-up' };

  it.each([INSTANCE, CLUSTER])('%s: is left out right after the switch away from it', async (type) => {
    const switched = await read(type, managed, own);
    expect(switched).toMatchObject({ ManageMasterUserPassword: false });
    expect(switched).not.toHaveProperty('MasterUserSecret');
  });

  it.each([
    ['any other read', managed, own, false],
    ['an update that keeps it', managed, managed, true],
    ['a secret turned on outside cdkd', own, own, true],
    ['an update that sends no password', managed, {}, true],
  ])('stays in %s', async (_label, before, after, ownWrite) => {
    for (const type of [INSTANCE, CLUSTER]) {
      expect(await read(type, before, after, ownWrite)).toMatchObject({
        ManageMasterUserPassword: true,
        MasterUserSecret: { KmsKeyId: 'key' },
      });
    }
  });
});

it.each([
  [true, false],
  [false, true],
])('a DocumentDB cluster, own write %s: managed %s after the switch away', async (afterOwnWrite, managed) => {
  answers({}, { DBClusterIdentifier: 'db', MasterUserSecret: { KmsKeyId: 'key' } });
  const read = await new DocDBProvider().readCurrentState(
    'db',
    'Db',
    'AWS::DocDB::DBCluster',
    { MasterUserPassword: 'made-up' },
    { afterOwnWrite, previousProperties: { ManageMasterUserPassword: true } } as never
  );
  expect(read).toMatchObject({ ManageMasterUserPassword: managed });
  expect(Object.hasOwn(read as object, 'MasterUserSecretKmsKeyId')).toBe(managed);
});

describe('ownUpdateInTransition', () => {
  const moving = (type: string) => new RDSProvider().ownUpdateInTransition('db', type, NAMES);

  it.each([
    ['modifying', {}, NAMES],
    ['available', { DBInstanceClass: 'db.t4g.small' }, NAMES],
    ['available', {}, new Set()],
    ['storage-optimization', undefined, new Set()],
    ['backing-up', {}, new Set()],
  ])('status %s with pending %o', async (status, values, expected) => {
    answers(
      { DBInstanceStatus: status, PendingModifiedValues: values },
      { Status: status, PendingModifiedValues: values }
    );
    expect(await moving(INSTANCE)).toEqual(expected);
    expect(await moving(CLUSTER)).toEqual(expected);
  });

  it('does not make the next update of a moving database refuse', () => {
    expect((new RDSProvider() as ResourceProvider).unsettledInTransition).toBeUndefined();
  });

  it('answers nothing when the read fails, so no value is taken as moving', async () => {
    const failing = (name: string, message: string): void => {
      send.mockImplementation(async (command?: unknown) => {
        if (command !== undefined) throw Object.assign(new Error(message), { name });
      });
    };
    failing('AccessDenied', 'no');
    await expect(moving(INSTANCE)).rejects.toThrow('no');
    failing('ThrottlingException', 'Rate exceeded');
    await expect(moving(INSTANCE)).rejects.toThrow('Rate exceeded');
  });
});
