import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: vi.fn(), config: { region: () => Promise.resolve('eu-west-1') } },
  }),
}));

import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import {
  ATOMIC_FINAL_SNAPSHOT_TYPES,
  CC_ROUTED_SDK_SNAPSHOT_TYPES,
  PRE_DELETE_SNAPSHOT_TYPES,
  finalSnapshotMechanism,
} from '../../../src/provisioning/final-snapshot.js';
import { sdkDeleteFamilyOf } from '../../../src/provisioning/cloud-control/delete-guards.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';

/**
 * CloudFormation's `DeletionPolicy: Snapshot` types; keep literal so the population cannot shrink
 * with the sets under test.
 */
const CFN_SNAPSHOT_TYPES = [
  'AWS::DocDB::DBCluster',
  'AWS::EC2::Volume',
  'AWS::ElastiCache::CacheCluster',
  'AWS::ElastiCache::ReplicationGroup',
  'AWS::Neptune::DBCluster',
  'AWS::RDS::DBCluster',
  'AWS::RDS::DBInstance',
  'AWS::Redshift::Cluster',
];

const RECORDED_CC_REFUSALS: ReadonlyMap<string, string> = new Map();

const providerClasses = await loadProviderClasses();
const registry = new ProviderRegistry();
registerAllProviders(registry, providerClasses);

describe('the snapshot-capable population', () => {
  it("is CloudFormation's list, all of it handled by one mechanism", () => {
    expect(CFN_SNAPSHOT_TYPES).toHaveLength(8);
    expect([...ATOMIC_FINAL_SNAPSHOT_TYPES, ...PRE_DELETE_SNAPSHOT_TYPES].sort()).toEqual(
      [...CFN_SNAPSHOT_TYPES].sort()
    );
  });
});

describe('no Cloud Control-routable snapshot-capable type is refused without a recorded reason', () => {
  it.each(CFN_SNAPSHOT_TYPES)('%s', (type) => {
    const unroutable = registry.ccRouteUnavailableReason(type);
    if (unroutable !== undefined) {
      expect(finalSnapshotMechanism(type, 'cc-api', {})).toBe('refuse-cc-routed');
      return;
    }
    const mechanism = finalSnapshotMechanism(type, 'cc-api', {});
    if (RECORDED_CC_REFUSALS.has(type)) {
      expect(mechanism).toBe('refuse-cc-routed');
      return;
    }
    expect(['cc-sdk-provider', 'pre-delete-snapshot']).toContain(mechanism);
  });

  it('every snapshot-capable type is Cloud Control-routable', () => {
    const unroutable = CFN_SNAPSHOT_TYPES.filter(
      (type) => registry.ccRouteUnavailableReason(type) !== undefined
    );
    expect(unroutable).toEqual([]);
  });
});

describe('each hand-off goes to the SDK provider cdkd registers for the type', () => {
  it.each([...CC_ROUTED_SDK_SNAPSHOT_TYPES])('%s', async (type) => {
    expect(registry.hasProvider(type)).toBe(true);
    expect(sdkDeleteFamilyOf(type)).toBeDefined();
    const delegate = await new CloudControlProvider().sdkDeleteDelegateInCcRegion(
      type,
      'Db',
      'db-1'
    );
    expect(delegate.constructor).toBe(registry.getProvider(type).constructor);
  });

  it('covers every atomic type Cloud Control can serve', () => {
    const servable = [...ATOMIC_FINAL_SNAPSHOT_TYPES].filter(
      (type) => registry.ccRouteUnavailableReason(type) === undefined
    );
    expect([...CC_ROUTED_SDK_SNAPSHOT_TYPES].sort()).toEqual(servable.sort());
  });
});
