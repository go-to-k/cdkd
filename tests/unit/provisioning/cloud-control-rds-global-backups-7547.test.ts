/**
 * go-to-k/cdkd#7547 -- a Cloud Control-routed `AWS::RDS::DBCluster` under a
 * Delete policy whose record holds a non-string `GlobalClusterIdentifier`
 * (an unresolved intrinsic an import recorded) used to stay on Cloud Control,
 * whose handler drops the write-only `DeleteAutomatedBackups`. A record
 * declaring `false` now reads its global cluster live and goes to
 * `RDSProvider` with that name, which detaches it and keeps the backups.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockRdsSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));

vi.mock('@aws-sdk/client-rds', () => ({
  RDSClient: class {
    send = mockRdsSend;
    destroy = vi.fn();
  },
  DescribeGlobalClustersCommand: class DescribeGlobalClustersCommand {
    constructor(readonly input: unknown) {}
  },
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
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

const TYPE = 'AWS::RDS::DBCluster';
const ID = 'my-cluster';
const UNRESOLVED = { Ref: 'Global' };
const deletePolicy = { expectedRegion: 'us-east-1', deletionPolicy: 'Delete' } as const;

describe('CloudControlProvider.delete: RDS global member with DeleteAutomatedBackups false (#7547)', () => {
  let provider: CloudControlProvider;
  const delegateDelete = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    delegateDelete.mockResolvedValue(undefined);
    mockRdsSend.mockResolvedValue({
      GlobalClusters: [
        { GlobalClusterIdentifier: 'other', GlobalClusterMembers: [{ DBClusterArn: 'arn:aws:rds:us-east-1:1:cluster:x' }] },
        {
          GlobalClusterIdentifier: 'gc-1',
          GlobalClusterMembers: [{ DBClusterArn: `arn:aws:rds:us-east-1:123456789012:cluster:${ID}` }],
        },
      ],
    });
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'DeleteResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-1' } });
      }
      return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS' } });
    });
    provider = new CloudControlProvider();
    (provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = vi.fn(() =>
      Promise.resolve()
    );
    (
      provider as unknown as { sdkDeleteDelegateInCcRegion: () => Promise<unknown> }
    ).sdkDeleteDelegateInCcRegion = vi.fn(() => Promise.resolve({ delete: delegateDelete }));
  });

  it('reads the global cluster live and hands RDSProvider the resolved name, never DeleteResource', async () => {
    await provider.delete(
      'Cluster',
      ID,
      TYPE,
      { GlobalClusterIdentifier: UNRESOLVED, DeleteAutomatedBackups: false, Engine: 'aurora-mysql' },
      deletePolicy
    );
    expect(delegateDelete).toHaveBeenCalledTimes(1);
    expect(delegateDelete.mock.calls[0]![3]).toEqual({
      GlobalClusterIdentifier: 'gc-1',
      DeleteAutomatedBackups: false,
      Engine: 'aurora-mysql',
    });
    expect(mockCloudControlSend.mock.calls.filter((c) => c[0]?.constructor?.name === 'DeleteResourceCommand')).toHaveLength(0);
  });

  it('a cluster that is no longer a member goes to RDSProvider with no global cluster to detach', async () => {
    mockRdsSend.mockResolvedValue({ GlobalClusters: [] });
    await provider.delete(
      'Cluster',
      ID,
      TYPE,
      { GlobalClusterIdentifier: UNRESOLVED, DeleteAutomatedBackups: 'false' },
      deletePolicy
    );
    expect(delegateDelete.mock.calls[0]![3]).toEqual({ DeleteAutomatedBackups: 'false' });
  });

  it('a same-named member in another region is not this cluster', async () => {
    mockRdsSend.mockResolvedValue({
      GlobalClusters: [
        {
          GlobalClusterIdentifier: 'gc-west',
          GlobalClusterMembers: [{ DBClusterArn: `arn:aws:rds:us-west-2:123456789012:cluster:${ID}` }],
        },
      ],
    });
    await provider.delete('Cluster', ID, TYPE, { GlobalClusterIdentifier: UNRESOLVED, DeleteAutomatedBackups: false }, deletePolicy);
    expect(delegateDelete.mock.calls[0]![3]).toEqual({ DeleteAutomatedBackups: false });
  });

  it('a throttled read fails the delete instead of falling back to Cloud Control', async () => {
    mockRdsSend.mockRejectedValue(Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }));
    await expect(
      provider.delete('Cluster', ID, TYPE, { GlobalClusterIdentifier: UNRESOLVED, DeleteAutomatedBackups: false }, deletePolicy)
    ).rejects.toThrow();
    expect(delegateDelete).not.toHaveBeenCalled();
    expect(mockCloudControlSend.mock.calls.filter((c) => c[0]?.constructor?.name === 'DeleteResourceCommand')).toHaveLength(0);
  });

  it('an unreadable membership keeps the Cloud Control delete (as before)', async () => {
    mockRdsSend.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
    await provider.delete(
      'Cluster',
      ID,
      TYPE,
      { GlobalClusterIdentifier: UNRESOLVED, DeleteAutomatedBackups: false },
      deletePolicy
    );
    expect(delegateDelete).not.toHaveBeenCalled();
    expect(mockCloudControlSend.mock.calls.filter((c) => c[0]?.constructor?.name === 'DeleteResourceCommand')).toHaveLength(1);
  });

  it.each([
    ['no DeleteAutomatedBackups', {}],
    ['DeleteAutomatedBackups true', { DeleteAutomatedBackups: true }],
  ])('a record with %s makes no RDS read and keeps the Cloud Control delete', async (_l, extra) => {
    await provider.delete(
      'Cluster',
      ID,
      TYPE,
      { GlobalClusterIdentifier: UNRESOLVED, ...extra },
      deletePolicy
    );
    expect(mockRdsSend).not.toHaveBeenCalled();
    expect(delegateDelete).not.toHaveBeenCalled();
  });

  it('a Snapshot policy never takes this path', async () => {
    await provider
      .delete('Cluster', ID, TYPE, { GlobalClusterIdentifier: UNRESOLVED, DeleteAutomatedBackups: false }, {
        expectedRegion: 'us-east-1',
        deletionPolicy: 'Snapshot',
      })
      .catch(() => undefined);
    expect(mockRdsSend).not.toHaveBeenCalled();
    expect(delegateDelete).not.toHaveBeenCalled();
  });
});
