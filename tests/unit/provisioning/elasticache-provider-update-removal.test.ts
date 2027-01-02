// issue #1160 / #5004: absent-field removal (elasticache batch). Real CFn A/B (#5004):
// KEEP SnapshotRetentionLimit / AutoMinorVersionUpgrade / NotificationTopicArn
// (nothing is sent, so the live value stays); RESET LogDeliveryConfigurations
// (delivery disabled). ModifyCacheSubnetGroup has merge semantics, so a
// description DROPPED from the template is sent as its create-path default.
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-elasticache', async () => {
  const actual = await vi.importActual('@aws-sdk/client-elasticache');
  return {
    ...actual,
    ElastiCacheClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { ElastiCacheProvider } from '../../../src/provisioning/providers/elasticache-provider.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import { prepareRemovalForUpdate } from '../../../src/provisioning/update-removal.js';

describe('ElastiCacheProvider removal semantics (issues #1160, #5004)', () => {
  let provider: ElastiCacheProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new ElastiCacheProvider();
  });

  describe('CacheCluster update (ModifyCacheCluster)', () => {
    const mockClusterUpdate = () => {
      // updateCacheCluster: ModifyCacheCluster, then describe calls
      // (waitForClusterAvailable + final describe). No ARN in the describe
      // result, so applyTagDiff is skipped.
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValue({
        CacheClusters: [{ CacheClusterStatus: 'available', CacheNodeType: 'cache.t3.micro' }],
      });
    };

    it('keeps the live value of KEEP properties and disables removed log delivery (#5004)', async () => {
      mockClusterUpdate();

      await provider.update(
        'MyCluster',
        'my-cluster',
        'AWS::ElastiCache::CacheCluster',
        {
          Engine: 'redis',
          CacheNodeType: 'cache.t3.micro',
          NumCacheNodes: 1,
        },
        {
          Engine: 'redis',
          CacheNodeType: 'cache.t3.micro',
          NumCacheNodes: 1,
          SnapshotRetentionLimit: 5,
          AutoMinorVersionUpgrade: false,
          NotificationTopicArn: 'arn:aws:sns:us-east-1:123:topic',
          LogDeliveryConfigurations: [
            {
              LogType: 'slow-log',
              DestinationType: 'cloudwatch-logs',
              DestinationDetails: { CloudWatchLogsDetails: { LogGroup: '/ec/slow' } },
              LogFormat: 'json',
            },
          ],
          // Deliberately NOT reset on removal — must stay absent.
          EngineVersion: '7.1',
          CacheParameterGroupName: 'my-params',
          PreferredMaintenanceWindow: 'sun:23:00-mon:01:30',
          SnapshotWindow: '05:00-09:00',
          IpDiscovery: 'ipv4',
        }
      );

      const modifyCall = mockSend.mock.calls[0][0];
      expect(modifyCall.constructor.name).toBe('ModifyCacheClusterCommand');
      // #5004 (real CloudFormation A/B): CloudFormation KEEPS these three on
      // removal, so none is sent (absent = unchanged) and no
      // NotificationTopicStatus=inactive is sent.
      expect(modifyCall.input.SnapshotRetentionLimit).toBeUndefined();
      expect(modifyCall.input.AutoMinorVersionUpgrade).toBeUndefined();
      expect(modifyCall.input.NotificationTopicArn).toBeUndefined();
      expect(modifyCall.input.NotificationTopicStatus).toBeUndefined();
      // RESET (#5004 A/B: CloudFormation disables delivery): every previously-configured log type gets
      // an explicit disable entry.
      expect(modifyCall.input.LogDeliveryConfigurations).toEqual([
        { LogType: 'slow-log', Enabled: false },
      ]);
      // Deliberate non-resets: removal of these must NOT synthesize any
      // value — each stays absent (no change). Pins the per-field rationale
      // comment in updateCacheCluster.
      expect(modifyCall.input.EngineVersion).toBeUndefined();
      expect(modifyCall.input.CacheParameterGroupName).toBeUndefined();
      expect(modifyCall.input.PreferredMaintenanceWindow).toBeUndefined();
      expect(modifyCall.input.SnapshotWindow).toBeUndefined();
      expect(modifyCall.input.IpDiscovery).toBeUndefined();
    });

    it('declares no removalDefaults for the KEEP properties, so the caller injects none (#5004)', () => {
      // The deploy / rollback caller runs prepareRemovalForUpdate and hands
      // the injected properties to update(); a restored removalDefaults entry
      // (e.g. AutoMinorVersionUpgrade: true) would be re-sent there even
      // though the direct update() path sends nothing.
      expect((provider as ResourceProvider).removalDefaults?.get('AWS::ElastiCache::CacheCluster')).toBeUndefined();

      const baseline = {
        Engine: 'redis',
        SnapshotRetentionLimit: 5,
        AutoMinorVersionUpgrade: false,
        NotificationTopicArn: 'arn:aws:sns:us-east-1:123:topic',
      };
      const prepared = prepareRemovalForUpdate(
        provider,
        'AWS::ElastiCache::CacheCluster',
        { Engine: 'redis' },
        baseline
      );
      expect(prepared.injected).toEqual([]);
      expect(prepared.properties).not.toHaveProperty('AutoMinorVersionUpgrade');
      expect(prepared.properties).not.toHaveProperty('SnapshotRetentionLimit');
      expect(prepared.properties).not.toHaveProperty('NotificationTopicArn');
    });

    it('leaves a never-present field absent (no spurious reset value)', async () => {
      mockClusterUpdate();

      await provider.update(
        'MyCluster',
        'my-cluster',
        'AWS::ElastiCache::CacheCluster',
        { Engine: 'redis', CacheNodeType: 'cache.t3.micro' },
        { Engine: 'redis', CacheNodeType: 'cache.t3.micro' }
      );

      const modifyCall = mockSend.mock.calls[0][0];
      expect(modifyCall.input.SnapshotRetentionLimit).toBeUndefined();
      expect(modifyCall.input.AutoMinorVersionUpgrade).toBeUndefined();
      expect(modifyCall.input.NotificationTopicArn).toBeUndefined();
      expect(modifyCall.input.NotificationTopicStatus).toBeUndefined();
      expect(modifyCall.input.LogDeliveryConfigurations).toBeUndefined();
    });

    it('passes kept/changed fields through unchanged while a removed KEEP one sends nothing', async () => {
      mockClusterUpdate();

      await provider.update(
        'MyCluster',
        'my-cluster',
        'AWS::ElastiCache::CacheCluster',
        {
          Engine: 'redis',
          CacheNodeType: 'cache.t3.micro',
          // CFn number props may arrive as strings — coercion preserved.
          SnapshotRetentionLimit: '7',
          NotificationTopicArn: 'arn:aws:sns:us-east-1:123:topic',
        },
        {
          Engine: 'redis',
          CacheNodeType: 'cache.t3.micro',
          SnapshotRetentionLimit: 5,
          NotificationTopicArn: 'arn:aws:sns:us-east-1:123:topic',
          AutoMinorVersionUpgrade: false,
        }
      );

      const modifyCall = mockSend.mock.calls[0][0];
      expect(modifyCall.input.SnapshotRetentionLimit).toBe(7);
      // Kept ARN: sent with an explicit active status so a topic that was set
      // inactive outside cdkd (or by a pre-#5004 cdkd) is reactivated.
      expect(modifyCall.input.NotificationTopicArn).toBe('arn:aws:sns:us-east-1:123:topic');
      expect(modifyCall.input.NotificationTopicStatus).toBe('active');
      // Removed in this update (previous false): KEEP, nothing sent.
      expect(modifyCall.input.AutoMinorVersionUpgrade).toBeUndefined();
    });

    it('disables only the log types dropped from the template (per-entry removal)', async () => {
      mockClusterUpdate();

      const engineLog = {
        LogType: 'engine-log',
        DestinationType: 'cloudwatch-logs',
        DestinationDetails: { CloudWatchLogsDetails: { LogGroup: '/ec/engine' } },
        LogFormat: 'json',
      };
      await provider.update(
        'MyCluster',
        'my-cluster',
        'AWS::ElastiCache::CacheCluster',
        {
          Engine: 'redis',
          CacheNodeType: 'cache.t3.micro',
          LogDeliveryConfigurations: [engineLog],
        },
        {
          Engine: 'redis',
          CacheNodeType: 'cache.t3.micro',
          LogDeliveryConfigurations: [
            engineLog,
            {
              LogType: 'slow-log',
              DestinationType: 'cloudwatch-logs',
              DestinationDetails: { CloudWatchLogsDetails: { LogGroup: '/ec/slow' } },
              LogFormat: 'json',
            },
          ],
        }
      );

      const modifyCall = mockSend.mock.calls[0][0];
      expect(modifyCall.input.LogDeliveryConfigurations).toEqual([
        engineLog,
        { LogType: 'slow-log', Enabled: false },
      ]);
    });
  });

  describe('SubnetGroup update (ModifyCacheSubnetGroup)', () => {
    it('resets a removed description to the create-path default', async () => {
      mockSend.mockResolvedValueOnce({});

      await provider.update(
        'MySubnetGroup',
        'my-subnet-group',
        'AWS::ElastiCache::SubnetGroup',
        { SubnetIds: ['subnet-1'] },
        { SubnetIds: ['subnet-1'], Description: 'custom description' }
      );

      const modifyCall = mockSend.mock.calls[0][0];
      expect(modifyCall.constructor.name).toBe('ModifyCacheSubnetGroupCommand');
      expect(modifyCall.input.CacheSubnetGroupDescription).toBe('Subnet group for MySubnetGroup');
    });

    it('resets a removed API-spelled CacheSubnetGroupDescription too', async () => {
      mockSend.mockResolvedValueOnce({});

      await provider.update(
        'MySubnetGroup',
        'my-subnet-group',
        'AWS::ElastiCache::SubnetGroup',
        { SubnetIds: ['subnet-1'] },
        { SubnetIds: ['subnet-1'], CacheSubnetGroupDescription: 'custom description' }
      );

      const modifyCall = mockSend.mock.calls[0][0];
      expect(modifyCall.input.CacheSubnetGroupDescription).toBe('Subnet group for MySubnetGroup');
    });

    it('leaves a never-present description absent and passes a kept one through', async () => {
      mockSend.mockResolvedValueOnce({});
      await provider.update(
        'MySubnetGroup',
        'my-subnet-group',
        'AWS::ElastiCache::SubnetGroup',
        { SubnetIds: ['subnet-1'] },
        { SubnetIds: ['subnet-1'] }
      );
      expect(mockSend.mock.calls[0][0].input.CacheSubnetGroupDescription).toBeUndefined();

      mockSend.mockResolvedValueOnce({});
      await provider.update(
        'MySubnetGroup',
        'my-subnet-group',
        'AWS::ElastiCache::SubnetGroup',
        { SubnetIds: ['subnet-1'], Description: 'kept' },
        { SubnetIds: ['subnet-1'], Description: 'old' }
      );
      expect(mockSend.mock.calls[1][0].input.CacheSubnetGroupDescription).toBe('kept');
    });

    // An update of Tags alone modifies nothing, and ElastiCache refuses that.
    const TYPE = 'AWS::ElastiCache::SubnetGroup';
    const ARN = 'arn:aws:elasticache:us-east-1:123456789012:subnetgroup:my-subnet-group';
    const refused = (message: string, name = 'InvalidParameterValueException'): Error =>
      Object.assign(new Error(message), { name });
    const tagged = (value: string): Record<string, unknown> => ({
      SubnetIds: ['subnet-1'],
      Description: 'd',
      Tags: [{ Key: 'team', Value: value }],
    });
    const sent = (): string[] => mockSend.mock.calls.map((c) => c[0].constructor.name);

    it('writes the tags when ElastiCache says no modification was requested', async () => {
      mockSend.mockRejectedValueOnce(refused('No modifications were requested.'));
      mockSend.mockResolvedValueOnce({ CacheSubnetGroups: [{ ARN }] });
      mockSend.mockResolvedValueOnce({ TagList: [{ Key: 'team', Value: 'a' }] });
      mockSend.mockResolvedValueOnce({});

      await provider.update('G', 'my-subnet-group', TYPE, tagged('b'), tagged('a'));

      expect(sent()).toEqual([
        'ModifyCacheSubnetGroupCommand',
        'DescribeCacheSubnetGroupsCommand',
        'ListTagsForResourceCommand',
        'AddTagsToResourceCommand',
      ]);
      expect(mockSend.mock.calls[1]![0].input).toEqual({
        CacheSubnetGroupName: 'my-subnet-group',
      });
      expect(mockSend.mock.calls[3]![0].input).toEqual({
        ResourceName: ARN,
        Tags: [{ Key: 'team', Value: 'b' }],
      });
    });

    it('writes no tag when the group is not found after that answer', async () => {
      mockSend.mockRejectedValueOnce(refused('No modifications were requested.'));
      mockSend.mockResolvedValueOnce({ CacheSubnetGroups: [] });
      await expect(
        provider.update('G', 'my-subnet-group', TYPE, tagged('b'), tagged('a'))
      ).rejects.toThrow();
      expect(sent()).toEqual(['ModifyCacheSubnetGroupCommand', 'DescribeCacheSubnetGroupsCommand']);
    });

    it.each([
      refused('The subnet ID subnet-1 does not exist.'),
      refused('No modifications were requested.', 'ThrottlingException'),
    ])('still fails on another refusal: $name $message', async (error) => {
      mockSend.mockRejectedValueOnce(error);
      await expect(
        provider.update('G', 'my-subnet-group', TYPE, tagged('b'), tagged('a'))
      ).rejects.toThrow('Failed to update CacheSubnetGroup G');
      expect(sent()).toEqual(['ModifyCacheSubnetGroupCommand']);
    });
  });

  describe('readCurrentState notification gate (post-removal round-trip)', () => {
    it('omits NotificationTopicArn when the topic status is inactive', async () => {
      mockSend.mockResolvedValueOnce({
        CacheClusters: [
          {
            CacheClusterId: 'my-cluster',
            Engine: 'redis',
            NotificationConfiguration: {
              TopicArn: 'arn:aws:sns:us-east-1:123:topic',
              TopicStatus: 'inactive',
            },
          },
        ],
      });

      const state = await provider.readCurrentState(
        'my-cluster',
        'MyCluster',
        'AWS::ElastiCache::CacheCluster'
      );
      expect(state).toBeDefined();
      expect((state as Record<string, unknown>)['NotificationTopicArn']).toBeUndefined();
    });

    it('emits NotificationTopicArn when the topic status is active', async () => {
      mockSend.mockResolvedValueOnce({
        CacheClusters: [
          {
            CacheClusterId: 'my-cluster',
            Engine: 'redis',
            NotificationConfiguration: {
              TopicArn: 'arn:aws:sns:us-east-1:123:topic',
              TopicStatus: 'active',
            },
          },
        ],
      });

      const state = await provider.readCurrentState(
        'my-cluster',
        'MyCluster',
        'AWS::ElastiCache::CacheCluster'
      );
      expect(state).toBeDefined();
      expect((state as Record<string, unknown>)['NotificationTopicArn']).toBe('arn:aws:sns:us-east-1:123:topic');
    });
  });
});
