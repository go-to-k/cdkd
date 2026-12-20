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

vi.mock('../../../src/utils/logger.js', () => {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const child = { ...log, child: vi.fn(() => child) };
  return { getLogger: () => ({ ...log, child: () => child }) };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';

/**
 * go-to-k/cdkd#8750, the integ's failure reproduced through the real provider:
 * a record names `NumNodeGroups` unsettled (written before #8745), so the
 * engine substitutes each unsettled name's PREVIOUS value with the live read
 * (`settleUnsettledPrevious`), and the read model never holds a write-only
 * key. The previous side then lacks `NumNodeGroups`, so both the never-applied
 * mark filter and the #809 write-only strip saw it as changed and re-added it;
 * the handler refused `Immutable`. The record's value
 * (`UpdateContext.unsettledRecordedValues`) is what the key was last sent as.
 * (A changed value stays: `unsettled-refused-keys-8750.test.ts`.)
 */

const RG = 'AWS::ElastiCache::ReplicationGroup';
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

/** The fixture's ClusterRedis after Steps 2a-2a3 (no EngineVersion / ClusterMode / replicas). */
const DESIRED = {
  ReplicationGroupDescription: 'cdkd ecrg-getatt cluster-mode group (#8739)',
  Engine: 'redis',
  CacheNodeType: 'cache.t3.micro',
  CacheParameterGroupName: 'default.redis7.cluster.on',
  AutomaticFailoverEnabled: true,
  NumNodeGroups: 1,
  CacheSubnetGroupName: 'sng',
  SecurityGroupIds: ['sg-1'],
};

function wire(): void {
  mockCloudFormationSend.mockResolvedValue({
    Schema: JSON.stringify({
      writeOnlyProperties: WRITE_ONLY.map((p) => `/properties/${p}`),
      createOnlyProperties: ['/properties/CacheSubnetGroupName', '/properties/ReplicationGroupId'],
    }),
  });
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    if (name === 'UpdateResourceCommand') {
      return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
    }
    if (name === 'GetResourceRequestStatusCommand') {
      return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'rg-1' } });
    }
    if (name === 'GetResourceCommand') {
      const { NumNodeGroups: _w, CacheParameterGroupName: _c, SecurityGroupIds: _s, CacheSubnetGroupName: _n, ...readable } = DESIRED;
      return Promise.resolve({
        ResourceDescription: { Identifier: 'rg-1', Properties: JSON.stringify({ ...readable, ClusterMode: 'enabled' }) },
      });
    }
    return Promise.resolve({});
  });
}

function sentPaths(): string[] {
  return mockCloudControlSend.mock.calls
    .filter((c) => c[0]?.constructor?.name === 'UpdateResourceCommand')
    .flatMap((c) =>
      (JSON.parse((c[0] as { input: { PatchDocument: string } }).input.PatchDocument) as Array<{ path: string }>).map(
        (op) => op.path
      )
    );
}

describe('the seeded record of the integ never re-sends NumNodeGroups (go-to-k/cdkd#8750)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    wire();
    provider = new CloudControlProvider();
  });

  it('drops the mark and the #809 re-add when the live-substituted previous side lacks it', async () => {
    // What the engine hands the provider: the unsettled name's previous value
    // came from the live read, which holds no write-only key.
    const { NumNodeGroups: _live, ...previous } = DESIRED;
    await provider.update('ClusterRedis', 'rg-1', RG, DESIRED, previous, {
      unsettledProperties: new Set(['NumNodeGroups']),
      unsettledRecordedValues: { NumNodeGroups: 1 },
      markUnsettled: () => undefined,
    });
    expect(sentPaths()).not.toContain('/NumNodeGroups');
  });
});
