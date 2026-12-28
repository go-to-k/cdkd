/**
 * go-to-k/cdkd#9635: AWS refuses any security group list beside a major version upgrade of an
 * Aurora or Neptune cluster, even an unchanged one ("Cannot change VPC security group while doing
 * a major version upgrade"). DocumentDB: docdb-major-upgrade-9635.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
const client = vi.hoisted(
  () => () => ({ send: mockSend, config: { region: () => Promise.resolve('us-east-1') } })
);

vi.mock('@aws-sdk/client-rds', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  RDSClient: vi.fn(client),
}));
vi.mock('@aws-sdk/client-docdb', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  DocDBClient: vi.fn(client),
}));
vi.mock('@aws-sdk/client-neptune', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  NeptuneClient: vi.fn(client),
}));

import type { UpdateContext } from '../../../src/types/resource.js';
import { NeptuneProvider } from '../../../src/provisioning/providers/neptune-provider.js';
import { DocDBProvider } from '../../../src/provisioning/providers/docdb-provider.js';
import { engineUpgradeApplied, isMajorEngineChange } from '../../../src/provisioning/providers/db-transition.js';
import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';

type Bag = Record<string, unknown>;

const CASES = [
  {
    type: 'AWS::RDS::DBCluster',
    base: { Engine: 'aurora-postgresql' },
    from: '15.20',
    major: '16.16',
    minor: '15.21',
    make: () => new RDSProvider(),
  },
  {
    type: 'AWS::Neptune::DBCluster',
    base: {},
    from: '1.4.7.0',
    major: '1.5.0.0',
    minor: '1.4.8.0',
    make: () => new NeptuneProvider(),
  },
  {
    type: 'AWS::DocDB::DBCluster',
    base: {},
    from: '4.0.0',
    major: '5.0.0',
    minor: '4.0.1',
    make: () => new DocDBProvider(),
  },
] as const;

describe('a major upgrade leaves unchanged security groups out (#9635)', () => {
  beforeEach(() => {
    mockSend.mockReset();
  });

  for (const { type, base, from, major, minor, make } of CASES) {
    const modify = async (next: Bag, previous: Bag, context?: UpdateContext): Promise<Bag> => {
      const live = {
        DBClusterIdentifier: 'c',
        Status: 'available',
        EngineVersion: next['EngineVersion'],
        VpcSecurityGroups: [
          { VpcSecurityGroupId: 'sg-a', Status: 'active' },
          { VpcSecurityGroupId: 'sg-b', Status: 'active' },
        ],
      };
      mockSend.mockImplementation((cmd: { constructor: { name: string } }) =>
        Promise.resolve(
          cmd.constructor.name === 'DescribeDBClustersCommand'
            ? { DBClusters: [live] }
            : { TagList: [] }
        )
      );
      const provider = make();
      (provider as unknown as { sleep: () => Promise<void> }).sleep = async () => undefined;
      await provider.update('L', 'c', type, { ...base, ...next }, { ...base, ...previous }, context);
      const inputs = mockSend.mock.calls
        .map(([cmd]) => cmd as { constructor: { name: string }; input: Bag })
        .filter((cmd) => cmd.constructor.name === 'ModifyDBClusterCommand');
      expect(inputs).toHaveLength(1);
      return inputs[0]!.input;
    };

    it.each([
      ['unchanged', ['sg-a', 'sg-b'], ['sg-a', 'sg-b'], undefined],
      ['reordered', ['sg-b', 'sg-a'], ['sg-a', 'sg-b'], undefined],
      ['changed', ['sg-a', 'sg-b'], ['sg-a'], ['sg-a', 'sg-b']],
      ['newly declared', ['sg-a', 'sg-b'], undefined, ['sg-a', 'sg-b']],
    ])(`${type}: %s groups in a major upgrade`, async (_label, next, previous, expected) => {
      const input = await modify(
        { EngineVersion: major, VpcSecurityGroupIds: next },
        { EngineVersion: from, ...(previous && { VpcSecurityGroupIds: previous }) }
      );
      expect(input['EngineVersion']).toBe(major);
      expect(input['AllowMajorVersionUpgrade']).toBe(true);
      expect(input['VpcSecurityGroupIds']).toEqual(expected);
    });

    it(`${type}: a minor upgrade still sends the declared groups`, async () => {
      const groups = { VpcSecurityGroupIds: ['sg-a', 'sg-b'] };
      const input = await modify(
        { ...groups, EngineVersion: minor },
        { ...groups, EngineVersion: from }
      );
      expect(input['EngineVersion']).toBe(minor);
      expect(input['VpcSecurityGroupIds']).toEqual(['sg-a', 'sg-b']);
    });

    it(`${type}: a replay to a record with no version leaves the old group out`, async () => {
      const input = await modify(
        { DBClusterParameterGroupName: 'old-family' },
        { EngineVersion: major, DBClusterParameterGroupName: 'new-family' },
        { replayingState: true }
      );
      expect(input['DBClusterParameterGroupName']).toBeUndefined();
    });

    // The cluster stays on the new version, where AWS refuses the old family's group.
    it.each([
      ['major', major, undefined],
      ['minor', minor, 'old-family'],
    ])(`${type}: a replay of a %s upgrade`, async (_label, upgraded, group) => {
      const input = await modify(
        { EngineVersion: from, DBClusterParameterGroupName: 'old-family', BackupRetentionPeriod: 1 },
        {
          EngineVersion: upgraded,
          DBClusterParameterGroupName: 'new-family',
          BackupRetentionPeriod: 2,
        },
        { replayingState: true }
      );
      expect(input['EngineVersion']).toBeUndefined();
      expect(input['DBClusterParameterGroupName']).toBe(group);
      expect(input['BackupRetentionPeriod']).toBe(1);
    });

    it(`${type}: an unchanged version is not sent`, async () => {
      const input = await modify(
        { EngineVersion: from, BackupRetentionPeriod: 2 },
        { EngineVersion: from, BackupRetentionPeriod: 1 }
      );
      expect(input['EngineVersion']).toBeUndefined();
    });

    it(`${type}: still sends the declared groups when the version stays`, async () => {
      const groups = { EngineVersion: from, VpcSecurityGroupIds: ['sg-a', 'sg-b'] };
      const input = await modify(
        { ...groups, BackupRetentionPeriod: 2 },
        { ...groups, BackupRetentionPeriod: 1 }
      );
      expect(input['VpcSecurityGroupIds']).toEqual(['sg-a', 'sg-b']);
    });
  }

  it('an upgrade AWS gives up fails, and a short `available` on the old version does not', () => {
    const old = { Status: 'available', EngineVersion: '4.0.0' };
    const upgrading = { Status: 'upgrading', EngineVersion: '4.0.0' };
    const applied = engineUpgradeApplied('L', '5.0.0');
    for (let read = 0; read < 50; read++) expect(applied(old)).toBe(false);
    expect(applied(upgrading)).toBe(false);
    for (let read = 0; read < 5; read++) expect(applied(old)).toBe(false);
    expect(applied(upgrading)).toBe(false);
    for (let read = 0; read < 5; read++) expect(applied(old)).toBe(false);
    expect(() => applied(old)).toThrow(/did not complete the upgrade of L to EngineVersion 5\.0\.0/);
    expect(applied({ Status: 'available', EngineVersion: '5.0.0' })).toBe(true);
  });

  it('reads a version the template holds as a number', () => {
    expect(isMajorEngineChange(15.4, 16.4, 'aurora-postgresql')).toBe(true);
    expect(isMajorEngineChange(16.4, '16.9', 'aurora-postgresql')).toBe(false);
    const read = { Status: 'available', EngineVersion: '16.4' };
    expect(engineUpgradeApplied('L', 16.4)(read)).toBe(true);
  });

  it('an upgrade that ends in a failed status fails, and a major-only version matches', () => {
    expect(() => engineUpgradeApplied('L', '5.0.0')({ Status: 'failed' })).toThrow(/status failed/);
    const applied = engineUpgradeApplied('L', '17');
    expect(applied({ Status: 'available', EngineVersion: '16.13' })).toBe(false);
    expect(applied({ Status: 'available', EngineVersion: '17.12' })).toBe(true);
  });

  it('Aurora: an upgrade waits for the new version', async () => {
    let reads = 0;
    let modified = false;
    mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'ModifyDBClusterCommand') modified = true;
      if (cmd.constructor.name !== 'DescribeDBClustersCommand') return Promise.resolve({});
      const done = modified && ++reads > 4;
      const cluster = {
        Status: done ? 'available' : 'upgrading',
        EngineVersion: done ? '16.16' : '15.20',
      };
      return Promise.resolve({ DBClusters: [cluster] });
    });
    const provider = new RDSProvider();
    (provider as unknown as { sleep: () => Promise<void> }).sleep = async () => undefined;
    const engine = { Engine: 'aurora-postgresql' };
    await provider.update(
      'L',
      'c',
      'AWS::RDS::DBCluster',
      { ...engine, EngineVersion: '16.16' },
      { ...engine, EngineVersion: '15.20' }
    );
    expect(reads).toBeGreaterThan(4);
  });

  it('Neptune: a rollback replay sends no version, and an upgrade waits for the new one', async () => {
    let reads = 0;
    let modified = false;
    mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'ModifyDBClusterCommand') modified = true;
      if (cmd.constructor.name !== 'DescribeDBClustersCommand') return Promise.resolve({});
      const done = modified && ++reads > 4;
      return Promise.resolve({
        DBClusters: [
          {
            Status: done ? 'available' : 'upgrading',
            EngineVersion: done ? '1.5.0.0' : '1.4.7.0',
          },
        ],
      });
    });
    const provider = new NeptuneProvider();
    (provider as unknown as { sleep: () => Promise<void> }).sleep = async () => undefined;
    const type = 'AWS::Neptune::DBCluster';
    const older = { EngineVersion: '1.4.7.0' };
    const newer = { EngineVersion: '1.5.0.0' };
    await provider.update('L', 'c', type, newer, older);
    expect(reads).toBeGreaterThan(4);

    mockSend.mockClear();
    await provider.update('L', 'c', type, older, newer, { replayingState: true });
    const [input] = mockSend.mock.calls
      .map(([cmd]) => cmd as { constructor: { name: string }; input: Bag })
      .filter((cmd) => cmd.constructor.name === 'ModifyDBClusterCommand')
      .map((cmd) => cmd.input);
    expect(input).toBeDefined();
    expect(input!['EngineVersion']).toBeUndefined();
    expect(input!['AllowMajorVersionUpgrade']).toBeUndefined();
  });
});
