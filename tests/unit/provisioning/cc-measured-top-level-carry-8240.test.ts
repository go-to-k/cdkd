import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { CC_TOP_LEVEL_REMOVALS } from '../../../src/provisioning/cc-top-level-removals.js';
import {
  REMOVED_OBJECT_CARRY,
  carriedLivePaths,
  nestedReadOnlyGaps,
  removedObjectEntries,
  withCarriedCreateOnlyMembers,
  withMeasuredRemovedObjects,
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
        if (Object.hasOwn(removedObjectEntries(type), root)) continue;
        const group = children.get(key) ?? [];
        group.push(rest.join('.'));
        children.set(key, group);
      }
      for (const [key, leaves] of children) {
        (pending.has(key) ? unresolved : measured).push(`${key} ${leaves.sort().join(' ')}`);
      }
    }
    expect(unresolved.sort()).toEqual(baseline('cc-read-only-removal-unmeasured-baseline.txt'));
    // Measurements only lower this cap (#8040, #8797, #8874).
    expect(unresolved.length).toBeLessThanOrEqual(40);
    // Other measured outcomes (including refusals and omitted removals)
    // belong to their observed shapes. A new descendant needs a fresh A/B.
    expect(measured.sort()).toEqual([
      'AWS::AppStream::Stack.StorageConnectors *.ResourceIdentifier',
      'AWS::Batch::ComputeEnvironment.ComputeResources Ec2Configuration.*.BatchImageStatus',
      'AWS::BedrockAgentCore::Harness.Environment AgentCoreRuntimeEnvironment.AgentRuntimeArn AgentCoreRuntimeEnvironment.AgentRuntimeId AgentCoreRuntimeEnvironment.AgentRuntimeName',
      'AWS::BedrockAgentCore::Harness.Memory ManagedMemoryConfiguration.Arn',
      'AWS::CloudFront::Function.FunctionMetadata FunctionARN',
      'AWS::CustomerProfiles::Domain.DataStore Readiness',
      'AWS::CustomerProfiles::Domain.RuleBasedMatching Status',
      'AWS::DLM::LifecyclePolicy.PolicyDetails CrossRegionCopyConfiguration CrossRegionCopyConfiguration.CopyInterval CrossRegionCopyConfiguration.CopyInterval.Interval CrossRegionCopyConfiguration.CopyInterval.IntervalUnit CrossRegionCopyConfiguration.Destinations CrossRegionCopyConfiguration.Destinations.*.TargetRegion',
      'AWS::DataSync::LocationAzureBlob.CmkSecretConfig SecretArn',
      'AWS::DataSync::LocationFSxWindows.CmkSecretConfig SecretArn',
      'AWS::DataSync::LocationHDFS.CmkSecretConfig SecretArn',
      'AWS::DataSync::LocationObjectStorage.CmkSecretConfig SecretArn',
      'AWS::DataSync::LocationSMB.CmkSecretConfig SecretArn',
      'AWS::DataZone::ProjectProfile.EnvironmentConfigurations *.ConfigurationParameters.ResolvedParameters *.EnvironmentConfigurationId',
      'AWS::EKS::Capability.Configuration ArgoCd.AwsIdc.IdcManagedApplicationArn ArgoCd.ServerUrl',
      'AWS::EKS::Cluster.KubernetesNetworkConfig ServiceIpv6Cidr',
      'AWS::Events::Connection.AuthParameters ConnectivityParameters.ResourceParameters.ResourceAssociationArn',
      'AWS::Events::Connection.InvocationConnectivityParameters ResourceParameters.ResourceAssociationArn',
      'AWS::GameLift::ContainerFleet.Locations *.PlayerGatewayStatus',
      'AWS::GameLift::Fleet.Locations *.PlayerGatewayStatus',
      'AWS::Glue::Catalog.FederatedCatalog SyncConfiguration.AssetsSyncConfiguration.ManagedCrawlerDetails SyncConfiguration.AssetsSyncConfiguration.ManagedCrawlerDetails.CrawlerArn SyncConfiguration.AssetsSyncConfiguration.ManagedCrawlerDetails.Error SyncConfiguration.AssetsSyncConfiguration.ManagedCrawlerDetails.Error.ErrorCode SyncConfiguration.AssetsSyncConfiguration.ManagedCrawlerDetails.Error.ErrorMessage SyncConfiguration.AssetsSyncConfiguration.ManagedCrawlerDetails.Status SyncConfiguration.LineageSyncConfiguration.ManagedCrawlerDetails SyncConfiguration.LineageSyncConfiguration.ManagedCrawlerDetails.CrawlerArn SyncConfiguration.LineageSyncConfiguration.ManagedCrawlerDetails.Error SyncConfiguration.LineageSyncConfiguration.ManagedCrawlerDetails.Error.ErrorCode SyncConfiguration.LineageSyncConfiguration.ManagedCrawlerDetails.Error.ErrorMessage SyncConfiguration.LineageSyncConfiguration.ManagedCrawlerDetails.Status',
      'AWS::Glue::UserDefinedFunction.ResourceUris *.LastModified',
      'AWS::IoTSiteWise::Asset.AssetHierarchies *.Id',
      'AWS::IoTSiteWise::Asset.AssetProperties *.Id',
      'AWS::IoTSiteWise::AssetModel.AssetModelHierarchies *.Id',
      'AWS::Lightsail::Domain.DomainEntries *.Id',
      'AWS::Lightsail::Instance.Networking MonthlyTransfer.GbPerMonthAllocated',
      'AWS::MWAA::Environment.LoggingConfiguration DagProcessingLogs.CloudWatchLogGroupArn SchedulerLogs.CloudWatchLogGroupArn TaskLogs.CloudWatchLogGroupArn WebserverLogs.CloudWatchLogGroupArn WorkerLogs.CloudWatchLogGroupArn',
      'AWS::MediaPackageV2::OriginEndpoint.HlsManifests *.Url',
      'AWS::MediaPackageV2::OriginEndpoint.LowLatencyHlsManifests *.Url',
      'AWS::RDS::DBCluster.MasterUserSecret SecretArn',
      'AWS::RDS::DBInstance.AdditionalStorageVolumes *.StorageOperationPercentProgress *.StorageOperationStatus',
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
    expect(
      withMeasuredRemovedObjects(patch, {}, 'AWS::MediaTailor::PlaybackConfiguration')
    ).toEqual([
      { op: 'replace', path: '/DashConfiguration', value: {} },
      { op: 'replace', path: '/HlsConfiguration', value: {} },
      ...other,
    ]);
    expect(withMeasuredRemovedObjects(patch, {}, 'AWS::Test::Other')).toEqual(patch);
  });

  const setAt = (root: Record<string, unknown>, path: readonly string[], value: unknown): void => {
    let node = root;
    for (const segment of path.slice(0, -1)) {
      node[segment] ??= {};
      node = node[segment] as Record<string, unknown>;
    }
    node[path[path.length - 1]!] = value;
  };
  for (const [type, entries] of Object.entries(REMOVED_OBJECT_CARRY)) {
    const keys = Object.keys(entries).filter((object) => !object.includes('.'));
    it.each(keys)(type + '.%s carries the measured defaults and the live read-only members', (key) => {
      const paths = READ_ONLY_PATHS_SNAPSHOT.get(type)!;
      const leaves = paths.filter(([parent, ...rest]) => parent === key && rest.length > 0);
      expect(leaves.length).toBeGreaterThan(0);
      const live: Record<string, unknown> = { [key]: { Writable: 'old' } };
      for (const leaf of leaves) setAt(live, leaf, 'live');
      const expected = structuredClone(entries[key]!) as Record<string, unknown>;
      for (const [, ...rest] of leaves) setAt(expected, rest, 'live');
      const previous = { [key]: { Writable: 'old' } };
      const path = '/' + key;
      const patch = [{ op: 'remove', path }] as const;
      const written = withMeasuredRemovedObjects(patch, previous, type);
      expect(written).toEqual([{ op: 'replace', path, value: entries[key] }]);
      const gaps = nestedReadOnlyGaps(written, paths, previous);
      expect(gaps).toEqual(leaves);
      const result = withCarriedCreateOnlyMembers(written, gaps, live);
      expect(result).toEqual([{ op: 'replace', path, value: expected }]);
      expect(carriedLivePaths(result[0]!)).toEqual(leaves);
      expect(patch).toEqual([{ op: 'remove', path }]);
      expect(written[0]!.value).toEqual(entries[key]);
      expect((live[key] as Record<string, unknown>).Writable).toBe('old');
    });
  }
});
