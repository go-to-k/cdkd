/**
 * go-to-k/cdkd#9635: AWS refuses a new major EngineVersion without AllowMajorVersionUpgrade, and
 * refuses any security group list beside it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-docdb', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  DocDBClient: vi.fn(() => ({
    send: mockSend,
    config: { region: () => Promise.resolve('us-east-1') },
  })),
}));

import { DocDBProvider } from '../../../src/provisioning/providers/docdb-provider.js';

type Bag = Record<string, unknown>;

/** The live cluster: its version moves only after `reads` describes, as an upgrade does. */
function arm(from: string, to: string, reads = 2): { statuses: string[] } {
  const seen = { statuses: [] as string[] };
  let modified = false;
  let left = reads;
  mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    switch (cmd.constructor.name) {
      case 'ModifyDBClusterCommand':
        modified = true;
        return Promise.resolve({});
      case 'DescribeDBClustersCommand': {
        const upgraded = modified && left-- <= 0;
        const Status = !modified || upgraded ? 'available' : 'upgrading';
        seen.statuses.push(Status);
        return Promise.resolve({
          DBClusters: [
            {
              DBClusterIdentifier: 'c',
              Status,
              EngineVersion: upgraded ? to : from,
              VpcSecurityGroups: [{ VpcSecurityGroupId: 'sg-1', Status: 'active' }],
            },
          ],
        });
      }
      default:
        return Promise.resolve({ TagList: [] });
    }
  });
  return seen;
}

async function update(next: Bag, previous: Bag, context?: Bag): Promise<Bag> {
  const provider = new DocDBProvider();
  (provider as unknown as { sleep: () => Promise<void> }).sleep = async () => undefined;
  await provider.update('L', 'c', 'AWS::DocDB::DBCluster', next, previous, context as never);
  const inputs = mockSend.mock.calls
    .map(([cmd]) => cmd as { constructor: { name: string }; input: Bag })
    .filter((cmd) => cmd.constructor.name === 'ModifyDBClusterCommand');
  expect(inputs).toHaveLength(1);
  return inputs[0]!.input;
}

const VERSIONS = ['3.6.0', '4.0.0', '5.0.0', '5.0.1', '8.0.0'];
const SG = ['sg-1'];

describe('DocDB DBCluster major version upgrade (#9635)', () => {
  beforeEach(() => {
    mockSend.mockReset();
  });
  afterEach(() => vi.unstubAllEnvs());

  it('sends the flag for every pair of versions with another major, recorded or read live', async () => {
    for (const from of VERSIONS) {
      for (const to of VERSIONS) {
        for (const recorded of [true, false]) {
          mockSend.mockReset();
          arm(from, to);
          const input = await update(
            { EngineVersion: to, VpcSecurityGroupIds: SG },
            { ...(recorded && { EngineVersion: from }), VpcSecurityGroupIds: SG }
          );
          const major = from.split('.')[0] !== to.split('.')[0];
          const label = `${from} -> ${to}${recorded ? '' : ' (not recorded)'}`;
          expect(input['EngineVersion'], label).toBe(from === to && recorded ? undefined : to);
          expect(input['AllowMajorVersionUpgrade'], label).toBe(major ? true : undefined);
          expect(input['VpcSecurityGroupIds'], label).toEqual(major ? undefined : SG);
        }
      }
    }
  });

  it('still sends a security group list that changed, for AWS to answer', async () => {
    arm('4.0.0', '5.0.0');
    const input = await update(
      { EngineVersion: '5.0.0', VpcSecurityGroupIds: SG },
      { EngineVersion: '4.0.0', VpcSecurityGroupIds: ['sg-0'] }
    );
    expect(input['VpcSecurityGroupIds']).toEqual(SG);
  });

  it('waits until the cluster runs the new version', async () => {
    const seen = arm('4.0.0', '5.0.0', 4);
    await update({ EngineVersion: '5.0.0' }, { EngineVersion: '4.0.0' });
    expect(seen.statuses.filter((status) => status === 'upgrading')).toHaveLength(4);
    expect(seen.statuses.at(-1)).toBe('available');
  });

  it('does not wait with CDKD_NO_WAIT', async () => {
    vi.stubEnv('CDKD_NO_WAIT', 'true');
    const seen = arm('4.0.0', '5.0.0', 4);
    await update({ EngineVersion: '5.0.0' }, { EngineVersion: '4.0.0' });
    expect(seen.statuses.at(-1)).toBe('upgrading');
  });

  it('a rollback replay sends no version, so no flag', async () => {
    arm('5.0.0', '5.0.0');
    const input = await update(
      { EngineVersion: '4.0.0', VpcSecurityGroupIds: SG },
      { EngineVersion: '5.0.0', VpcSecurityGroupIds: SG },
      { replayingState: true }
    );
    expect(input['EngineVersion']).toBeUndefined();
    expect(input['AllowMajorVersionUpgrade']).toBeUndefined();
    expect(input['VpcSecurityGroupIds']).toEqual(SG);
  });
});
