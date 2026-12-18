import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * go-to-k/cdkd#8558: deleting an `AWS::RDS::Deployment` after a switchover
 * leaves the old blue members the switchover renamed (`<name>-old1`); before
 * one, the green copy goes with the delete and nothing is named.
 */

const calls = vi.hoisted(() => [] as string[]);
const mockCloudControlSend = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());
const mockRdsSend = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-rds', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  RDSClient: class {
    send(cmd: { constructor: { name: string } }) {
      calls.push(cmd.constructor.name);
      return mockRdsSend(cmd);
    }
  },
}));

vi.mock('../../../src/utils/ambient-client-defaults.js', () => ({
  ambientClientDefaults: () => ({ credentials: async () => ({ accessKeyId: 'B', secretAccessKey: 'b' }) }),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: {
        region: () => Promise.resolve('us-east-1'),
        credentials: async () => ({ accessKeyId: 'A', secretAccessKey: 'a' }),
      },
    },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({ child: () => child, debug: vi.fn(), info: vi.fn(), warn: warnSpy, error: vi.fn() }),
  };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { oldBlueMembers } from '../../../src/provisioning/cloud-control/blue-green-companions.js';

const TYPE = 'AWS::RDS::Deployment';
const ACCT = '123456789012';
const ARN = `arn:aws:rds:us-east-1:${ACCT}:deployment:bgd-abc`;
const db = (id: string) => `arn:aws:rds:us-east-1:${ACCT}:db:${id}`;
const cluster = (id: string) => `arn:aws:rds:us-east-1:${ACCT}:cluster:${id}`;

function cc(model: Record<string, unknown> | undefined): void {
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    calls.push(name);
    if (name === 'DeleteResourceCommand') return Promise.resolve({ ProgressEvent: { RequestToken: 't' } });
    if (name === 'GetResourceRequestStatusCommand') {
      return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Operation: 'DELETE' } });
    }
    if (name === 'GetResourceCommand' && model !== undefined) {
      return Promise.resolve({ ResourceDescription: { Properties: JSON.stringify(model) } });
    }
    return Promise.reject(Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' }));
  });
}

function provider(): CloudControlProvider {
  const p = new CloudControlProvider();
  (p as unknown as { sleep: () => Promise<void> }).sleep = () => Promise.resolve();
  return p;
}

const warnings = (): string[] => warnSpy.mock.calls.map((c) => String(c[0]));

describe('RDS blue/green deployment delete names the old blue members (#8558)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    calls.length = 0;
    mockRdsSend.mockResolvedValue({ DBInstances: [{ DBInstanceIdentifier: 'x' }] });
  });

  it('after a switchover: reads before the delete and names the renamed old instance, keeping a final snapshot', async () => {
    cc({
      Arn: ARN,
      Status: 'SWITCHOVER_COMPLETED',
      SwitchoverDetails: [{ SourceMember: db('app-old1'), TargetMember: db('app'), SwitchoverDetailStatus: 'SWITCHOVER_COMPLETED' }],
    });
    await provider().delete('Bg', ARN, TYPE, { Source: db('app') });
    expect(calls.indexOf('GetResourceCommand')).toBeLessThan(calls.indexOf('DeleteResourceCommand'));
    const text = warnings().find((w) => w.includes('may have created'))!;
    expect(text).toContain('RDS DB instance app-old1 in us-east-1, the old blue instance the switchover renamed');
    expect(text).toContain(
      'aws rds delete-db-instance --db-instance-identifier app-old1 --final-db-snapshot-identifier app-old1-final --region us-east-1'
    );
    expect(text).toContain('Each may also be one of yours: check it before deleting it');
    expect(text).not.toContain('--skip-final-snapshot');
    // The new production instance is never named.
    expect(text).not.toContain('--db-instance-identifier app ');
    expect(text).not.toContain(ACCT);
  });

  it('an old blue read replica is named without a final snapshot, which RDS refuses for one', async () => {
    mockRdsSend.mockResolvedValue({ DBInstances: [{ ReadReplicaSourceDBInstanceIdentifier: 'other-db' }] });
    cc({
      Arn: ARN,
      Status: 'SWITCHOVER_COMPLETED',
      SwitchoverDetails: [{ SourceMember: db('rep-old1'), TargetMember: db('rep') }],
    });
    await provider().delete('Bg', ARN, TYPE, {});
    const text = warnings().find((w) => w.includes('may have created'))!;
    expect(text).toContain('aws rds delete-db-instance --db-instance-identifier rep-old1 --region us-east-1');
    expect(text).not.toContain('--final-db-snapshot-identifier');
    expect(calls.indexOf('DescribeDBInstancesCommand')).toBeLessThan(calls.indexOf('DeleteResourceCommand'));
  });

  it('when the replica read fails, keeps the final snapshot and says to drop it for a replica', async () => {
    mockRdsSend.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
    cc({
      Arn: ARN,
      Status: 'SWITCHOVER_COMPLETED',
      SwitchoverDetails: [{ SourceMember: db('app-old1'), TargetMember: db('app') }],
    });
    await provider().delete('Bg', ARN, TYPE, {});
    const text = warnings().find((w) => w.includes('may have created'))!;
    expect(text).toContain('--final-db-snapshot-identifier app-old1-final');
    expect(text).toContain('if it is a read replica, drop --final-db-snapshot-identifier');
  });

  it('never names a production member: one equal to the Target or a TargetMember is dropped', () => {
    const members = oldBlueMembers({
      Status: 'SWITCHOVER_COMPLETED',
      // As measured after a switchover: Source is the renamed old instance.
      Source: db('app-old1'),
      Target: db('app'),
      SwitchoverDetails: [
        { SourceMember: db('app-old1'), TargetMember: db('app') },
        // A malformed pair naming production as a source.
        { SourceMember: db('app'), TargetMember: db('x') },
        { SourceMember: db('x'), TargetMember: db('y') },
        // An -old name that is also a pair's target is production: dropped.
        { SourceMember: db('z-old1'), TargetMember: db('w') },
        { SourceMember: db('q-old1'), TargetMember: db('z-old1') },
      ],
    });
    expect(members.map((m) => m.id)).toEqual(['app-old1', 'q-old1']);
  });

  it('a stale model naming production as the source names nothing (only an -old<N> rename is named)', () => {
    const members = oldBlueMembers({
      Status: 'SWITCHOVER_COMPLETED',
      Target: db('app-green-xyz'),
      SwitchoverDetails: [{ SourceMember: db('app'), TargetMember: db('app-green-xyz') }],
    });
    expect(members).toEqual([]);
    expect(
      oldBlueMembers({
        Status: 'SWITCHOVER_COMPLETED',
        SwitchoverDetails: [{ SourceMember: db('app-old2'), TargetMember: db('app') }],
      }).map((m) => m.id)
    ).toEqual(['app-old2']);
  });

  it('before a switchover (the delete removes the green copy) names nothing', async () => {
    cc({
      Arn: ARN,
      Status: 'AVAILABLE',
      SwitchoverDetails: [{ SourceMember: db('app'), TargetMember: db('app-green-x'), SwitchoverDetailStatus: 'AVAILABLE' }],
    });
    await provider().delete('Bg', ARN, TYPE, {});
    expect(calls).toContain('GetResourceCommand');
    expect(warnings().filter((w) => w.includes('RDS'))).toEqual([]);
  });

  it('a switched-over Aurora deployment: the instances take no final snapshot of their own, the cluster keeps one', async () => {
    cc({
      Arn: ARN,
      Status: 'SWITCHOVER_COMPLETED',
      SwitchoverDetails: [
        { SourceMember: cluster('aur-old1'), TargetMember: cluster('aur') },
        { SourceMember: db('aur-1-old1'), TargetMember: db('aur-1') },
      ],
    });
    await provider().delete('Bg', ARN, TYPE, {});
    const text = warnings().find((w) => w.includes('may have created'))!;
    expect(text).toContain('aws rds delete-db-instance --db-instance-identifier aur-1-old1 --region us-east-1');
    expect(text).not.toContain('--final-db-snapshot-identifier aur-1-old1-final');
    expect(text).toContain(
      'aws rds delete-db-cluster --db-cluster-identifier aur-old1 --final-db-snapshot-identifier aur-old1-final --region us-east-1'
    );
    expect(text).toContain("Delete a cluster's instances before the cluster.");
    expect(text.indexOf('aur-1-old1')).toBeLessThan(text.indexOf('--db-cluster-identifier aur-old1'));
  });

  it('a switched-over Aurora deployment lists its instances before its cluster, with the order', () => {
    const members = oldBlueMembers({
      Status: 'SWITCHOVER_COMPLETED',
      SwitchoverDetails: [
        { SourceMember: cluster('aur-old1'), TargetMember: cluster('aur') },
        { SourceMember: db('aur-1-old1'), TargetMember: db('aur-1') },
        // Not a member kind cdkd names (a custom endpoint).
        { SourceMember: `arn:aws:rds:us-east-1:${ACCT}:cluster-endpoint:ep-old1` },
      ],
    });
    expect(members.map((m) => `${m.kind}:${m.id}`)).toEqual(['db:aur-1-old1', 'cluster:aur-old1']);
  });

  it('a read that fails before the delete says how to find the old instances', async () => {
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'GetResourceCommand') return Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
      if (name === 'DeleteResourceCommand') return Promise.resolve({ ProgressEvent: { RequestToken: 't' } });
      return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Operation: 'DELETE' } });
    });
    await provider().delete('Bg', ARN, TYPE, {});
    const text = warnings().join('\n');
    expect(text).toContain('could not read beforehand what RDS created');
    expect(text).toContain('the old blue instances a switchover renamed with an -old suffix');
    expect(text).toContain('aws rds describe-db-instances --region us-east-1');
  });

  it('a malformed or missing member ARN names nothing', () => {
    expect(oldBlueMembers({ Status: 'SWITCHOVER_COMPLETED', SwitchoverDetails: [{ SourceMember: 'not-an-arn' }, {}] })).toEqual([]);
    expect(oldBlueMembers({ Status: 'SWITCHOVER_COMPLETED' })).toEqual([]);
    expect(oldBlueMembers(undefined)).toEqual([]);
  });
});
