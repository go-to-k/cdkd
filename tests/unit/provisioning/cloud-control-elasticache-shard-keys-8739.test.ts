import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockCloudFormationSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCloudControlSend, config: { region: vi.fn() } },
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
import {
  clearWriteOnlyPropertiesCache,
  getWriteOnlyKeysKeptWhenOmittedOnRevert,
} from '../../../src/provisioning/write-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';

/**
 * go-to-k/cdkd#8739: a cluster-mode-enabled replication group's handler
 * refuses `NumNodeGroups` or `NodeGroupConfiguration` re-sent UNCHANGED
 * (NotUpdatable "Immutable", measured us-east-1): Cloud Control's previous
 * model never holds them (write-only), so the handler reads either as a shard
 * change. Every update re-added both, so every update of such a group failed.
 */

type PatchOp = { op: string; path: string; value?: unknown };

/** The registry schema's top-level write-only keys (us-east-1). */
const WRITE_ONLY = [
  'AuthToken',
  'CacheParameterGroupName',
  'CacheSecurityGroupNames',
  'CacheSubnetGroupName',
  'EngineVersion',
  'NotificationTopicArn',
  'PreferredMaintenanceWindow',
  'SecurityGroupIds',
  'SnapshotArns',
  'SnapshotName',
  'NodeGroupConfiguration',
  'NumNodeGroups',
  'KmsKeyId',
  'PrimaryClusterId',
  'PreferredCacheClusterAZs',
];

function wire(): void {
  mockCloudFormationSend.mockResolvedValue({
    Schema: JSON.stringify({
      writeOnlyProperties: WRITE_ONLY.map((p) => `/properties/${p}`),
      createOnlyProperties: [
        '/properties/CacheSubnetGroupName',
        '/properties/KmsKeyId',
        '/properties/PreferredCacheClusterAZs',
        '/properties/ReplicationGroupId',
        '/properties/SnapshotArns',
        '/properties/SnapshotName',
      ],
    }),
  });
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    if (name === 'UpdateResourceCommand') {
      return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-update' } });
    }
    if (name === 'GetResourceRequestStatusCommand') {
      return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'rg-1' } });
    }
    return Promise.resolve({});
  });
}

function sentPaths(): string[] {
  const call = mockCloudControlSend.mock.calls.find(
    (c) => c[0]?.constructor?.name === 'UpdateResourceCommand'
  );
  expect(call).toBeDefined();
  const ops = JSON.parse(
    (call![0] as { input: { PatchDocument: string } }).input.PatchDocument
  ) as PatchOp[];
  return ops.map((op) => `${op.op} ${op.path}`).sort();
}

/** The lane's group: the template a CDK app declares for a cluster-mode group. */
const GROUP = {
  Engine: 'redis',
  EngineVersion: '7.0',
  CacheNodeType: 'cache.t4g.micro',
  ReplicationGroupDescription: 'rg',
  NumNodeGroups: 1,
  ReplicasPerNodeGroup: 2,
  ClusterMode: 'enabled',
  AutomaticFailoverEnabled: true,
  CacheParameterGroupName: 'default.redis7.cluster.on',
  CacheSubnetGroupName: 'sng',
  SecurityGroupIds: ['sg-1'],
};

describe('CloudControlProvider update: unchanged shard keys of a replication group (go-to-k/cdkd#8739)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    wire();
    provider = new CloudControlProvider();
  });

  it('removes ReplicasPerNodeGroup without re-sending the unchanged NumNodeGroups', async () => {
    const { ReplicasPerNodeGroup: _dropped, ...desired } = GROUP;
    await provider.update('RgB', 'rg-1', 'AWS::ElastiCache::ReplicationGroup', desired, GROUP);
    // The other write-only keys are still re-added (#809): measured beside the omission.
    expect(sentPaths()).toEqual([
      'add /CacheParameterGroupName',
      'add /EngineVersion',
      'add /SecurityGroupIds',
      'remove /ReplicasPerNodeGroup',
    ]);
  });

  it('removes ClusterMode alone without re-sending the unchanged NumNodeGroups (lane 07 re-measure)', async () => {
    // The lane's failing patch also re-added EngineVersion, NumNodeGroups,
    // CacheParameterGroupName and SecurityGroupIds; NumNodeGroups alone is refused.
    const { ClusterMode: _dropped, ...desired } = GROUP;
    await provider.update('RgB', 'rg-1', 'AWS::ElastiCache::ReplicationGroup', desired, GROUP);
    expect(sentPaths()).toEqual([
      'add /CacheParameterGroupName',
      'add /EngineVersion',
      'add /SecurityGroupIds',
      'remove /ClusterMode',
    ]);
  });

  it('leaves an unchanged NodeGroupConfiguration out too, whichever row key is declared', async () => {
    const ngc = [{ NodeGroupId: '0001', ReplicaCount: 1, Slots: '0-16383' }];
    const previous = { ...GROUP, NodeGroupConfiguration: ngc, AuthToken: 'token-0123456789abcdef' };
    await provider.update(
      'RgB',
      'rg-1',
      'AWS::ElastiCache::ReplicationGroup',
      { ...previous, NodeGroupConfiguration: structuredClone(ngc), SnapshotRetentionLimit: 3 },
      previous
    );
    const paths = sentPaths();
    expect(paths).not.toContain('add /NumNodeGroups');
    expect(paths).not.toContain('add /NodeGroupConfiguration');
    expect(paths).not.toContain('add /AuthToken');
    expect(paths).toContain('add /SnapshotRetentionLimit');
  });

  it('keeps the shard keys out when the AuthToken changes beside them', async () => {
    const previous = { ...GROUP, AuthToken: 'token-0123456789abcdef' };
    await provider.update(
      'RgB',
      'rg-1',
      'AWS::ElastiCache::ReplicationGroup',
      { ...previous, AuthToken: 'token-fedcba9876543210' },
      previous
    );
    const paths = sentPaths();
    expect(paths).toContain('add /AuthToken');
    expect(paths).not.toContain('add /NumNodeGroups');
  });

  it('still sends a changed NumNodeGroups (an online reshard, refused or applied by AWS)', async () => {
    await provider.update(
      'RgB',
      'rg-1',
      'AWS::ElastiCache::ReplicationGroup',
      { ...GROUP, NumNodeGroups: 2 },
      GROUP
    );
    expect(sentPaths()).toContain('add /NumNodeGroups');
  });

  it('leaves both out of a drift --revert that does not write them', () => {
    const kept = getWriteOnlyKeysKeptWhenOmittedOnRevert(
      'AWS::ElastiCache::ReplicationGroup',
      { ...GROUP, NodeGroupConfiguration: [{ NodeGroupId: '0001', ReplicaCount: 1 }] },
      { ReplicasPerNodeGroup: 1 },
      new Set(['ReplicasPerNodeGroup']),
      new Set(WRITE_ONLY)
    );
    expect([...kept].sort()).toEqual(['AuthToken', 'NodeGroupConfiguration', 'NumNodeGroups']);
  });
});
