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
vi.mock('@aws-sdk/client-neptune', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  NeptuneClient: vi.fn(client),
}));

import { NeptuneProvider } from '../../../src/provisioning/providers/neptune-provider.js';
import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';

type Bag = Record<string, unknown>;

const CASES = [
  {
    type: 'AWS::RDS::DBCluster',
    base: { Engine: 'aurora-postgresql' },
    from: '15.20',
    major: '16.16',
    make: () => new RDSProvider(),
  },
  {
    type: 'AWS::Neptune::DBCluster',
    base: {},
    from: '1.4.7.0',
    major: '1.5.0.0',
    make: () => new NeptuneProvider(),
  },
] as const;

describe('a major upgrade leaves unchanged security groups out (#9635)', () => {
  beforeEach(() => {
    mockSend.mockReset();
  });

  for (const { type, base, from, major, make } of CASES) {
    const modify = async (next: Bag, previous: Bag): Promise<Bag> => {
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
      await provider.update('L', 'c', type, { ...base, ...next }, { ...base, ...previous });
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

    it(`${type}: still sends the declared groups when the version stays`, async () => {
      const groups = { EngineVersion: from, VpcSecurityGroupIds: ['sg-a', 'sg-b'] };
      const input = await modify(
        { ...groups, BackupRetentionPeriod: 2 },
        { ...groups, BackupRetentionPeriod: 1 }
      );
      expect(input['VpcSecurityGroupIds']).toEqual(['sg-a', 'sg-b']);
    });
  }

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
