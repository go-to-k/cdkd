import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { CC_TOP_LEVEL_REMOVALS } from '../../../src/provisioning/cc-top-level-removals.js';
import {
  REMOVED_TOP_LEVEL_AS_EMPTY,
  carriedLivePaths,
  nestedReadOnlyGaps,
  withCarriedCreateOnlyMembers,
  withMeasuredRemovalsAsEmpty,
} from '../../../src/provisioning/cc-nested-create-only-patch.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';

const baseline = (name: string) =>
  readFileSync(new URL(`../../../scripts/${name}`, import.meta.url), 'utf8')
    .split('\n')
    .filter((line) => line && !line.startsWith('#'));

describe('measured top-level block removals (#8240)', () => {
  it('accounts for every read-only descendant of an audited removal, including new children of known roots', () => {
    // The population test independently partitions updatable roots between
    // measured and unmeasured rows. Neither table says which children AWS owns.
    const pending = new Set(
      baseline('cc-top-level-removal-unmeasured-baseline.txt').flatMap((line) => {
        const [type, ...keys] = line.split(' ');
        return keys.map((key) => `${type}.${key}`);
      })
    );
    const unresolved: string[] = [];
    const measured: string[] = [];
    for (const [type, paths] of READ_ONLY_PATHS_SNAPSHOT) {
      const children = new Map<string, string[]>();
      for (const [root, ...rest] of paths) {
        if (root === undefined || rest.length === 0) continue;
        const key = `${type}.${root}`;
        if (!pending.has(key) && !Object.hasOwn(CC_TOP_LEVEL_REMOVALS.get(type) ?? {}, root)) continue;
        if (REMOVED_TOP_LEVEL_AS_EMPTY[type]?.includes(root)) continue;
        const group = children.get(key) ?? [];
        group.push(rest.join('.'));
        children.set(key, group);
      }
      for (const [key, leaves] of children) {
        (pending.has(key) ? unresolved : measured).push(`${key} ${leaves.sort().join(' ')}`);
      }
    }
    expect(unresolved.sort()).toEqual(baseline('cc-read-only-removal-unmeasured-baseline.txt'));
    // #8040 batch 13: tighten the cap after AppStream Stack StorageConnectors
    // (kept) and Lightsail Domain DomainEntries (reset) were measured.
    expect(unresolved.length).toBeLessThanOrEqual(62);
    // Other measured outcomes (including refusals and omitted removals)
    // belong to their observed shapes. A new descendant needs a fresh A/B.
    expect(measured.sort()).toEqual([
      'AWS::AppStream::Stack.StorageConnectors *.ResourceIdentifier',
      'AWS::Batch::ComputeEnvironment.ComputeResources Ec2Configuration.*.BatchImageStatus',
      'AWS::CloudFront::Function.FunctionMetadata FunctionARN',
      'AWS::EKS::Capability.Configuration ArgoCd.AwsIdc.IdcManagedApplicationArn ArgoCd.ServerUrl',
      'AWS::EKS::Cluster.KubernetesNetworkConfig ServiceIpv6Cidr',
      'AWS::Events::Connection.AuthParameters ConnectivityParameters.ResourceParameters.ResourceAssociationArn',
      'AWS::Glue::Catalog.FederatedCatalog SyncConfiguration.AssetsSyncConfiguration.ManagedCrawlerDetails SyncConfiguration.AssetsSyncConfiguration.ManagedCrawlerDetails.CrawlerArn SyncConfiguration.AssetsSyncConfiguration.ManagedCrawlerDetails.Error SyncConfiguration.AssetsSyncConfiguration.ManagedCrawlerDetails.Error.ErrorCode SyncConfiguration.AssetsSyncConfiguration.ManagedCrawlerDetails.Error.ErrorMessage SyncConfiguration.AssetsSyncConfiguration.ManagedCrawlerDetails.Status SyncConfiguration.LineageSyncConfiguration.ManagedCrawlerDetails SyncConfiguration.LineageSyncConfiguration.ManagedCrawlerDetails.CrawlerArn SyncConfiguration.LineageSyncConfiguration.ManagedCrawlerDetails.Error SyncConfiguration.LineageSyncConfiguration.ManagedCrawlerDetails.Error.ErrorCode SyncConfiguration.LineageSyncConfiguration.ManagedCrawlerDetails.Error.ErrorMessage SyncConfiguration.LineageSyncConfiguration.ManagedCrawlerDetails.Status',
      'AWS::Glue::UserDefinedFunction.ResourceUris *.LastModified',
      'AWS::IoTSiteWise::Asset.AssetHierarchies *.Id',
      'AWS::IoTSiteWise::Asset.AssetProperties *.Id',
      'AWS::IoTSiteWise::AssetModel.AssetModelHierarchies *.Id',
      'AWS::Lightsail::Domain.DomainEntries *.Id',
      'AWS::RDS::DBCluster.MasterUserSecret SecretArn',
      'AWS::RDS::DBInstance.MasterUserSecret SecretArn',
      'AWS::Route53Resolver::FirewallRuleGroup.FirewallRules *.FirewallRuleType.AutoAllowlist.AutoAllowlistFirewallDomainListId *.FirewallThreatProtectionId *.Status',
      'AWS::Synthetics::Canary.Code SourceLocationArn',
    ]);
  });

  it('handles both playback endpoints without changing other removals or explicit settings', () => {
    const other = [
      { op: 'remove', path: '/Bumper' },
      { op: 'remove', path: '/DashConfiguration/MpdLocation' },
      { op: 'replace', path: '/DashConfiguration', value: { MpdLocation: 'DISABLED' } },
    ] as const;
    const patch = [
      { op: 'remove', path: '/DashConfiguration' },
      { op: 'remove', path: '/HlsConfiguration' },
      ...other,
    ] as const;
    expect(withMeasuredRemovalsAsEmpty(patch, 'AWS::MediaTailor::PlaybackConfiguration')).toEqual([
      { op: 'replace', path: '/DashConfiguration', value: {} },
      { op: 'replace', path: '/HlsConfiguration', value: {} },
      ...other,
    ]);
    expect(withMeasuredRemovalsAsEmpty(patch, 'AWS::Test::Other')).toEqual(patch);
  });

  for (const [type, keys] of Object.entries(REMOVED_TOP_LEVEL_AS_EMPTY)) {
    it.each(keys)(type + '.%s carries only the live read-only members', (key) => {
      const paths = READ_ONLY_PATHS_SNAPSHOT.get(type)!;
      const leaves = paths.filter(([parent]) => parent === key);
      expect(leaves.length).toBeGreaterThan(0);
      expect(leaves.every((path) => path.length === 2)).toBe(true);
      const readOnly = Object.fromEntries(leaves.map(([, leaf]) => [leaf!, 'live']));
      const previous = { [key]: { Writable: 'old' } };
      const live = { [key]: { ...readOnly, Writable: 'old' } };
      const path = '/' + key;
      const patch = [{ op: 'remove', path }] as const;
      const empty = withMeasuredRemovalsAsEmpty(patch, type);
      const gaps = nestedReadOnlyGaps(empty, paths, previous, type);
      expect(gaps).toEqual(leaves);
      const result = withCarriedCreateOnlyMembers(empty, gaps, live);
      expect(result).toEqual([{ op: 'replace', path, value: readOnly }]);
      expect(carriedLivePaths(result[0]!)).toEqual(leaves);
      expect(patch).toEqual([{ op: 'remove', path }]);
      expect(empty[0]!.value).toEqual({});
      expect(live[key]!.Writable).toBe('old');
    });
  }
});
