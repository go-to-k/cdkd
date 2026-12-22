import { safeMsg } from '../../../utils/display-safe.js';
import { innerWaitCapMs } from '../../slow-cc-operation-timeouts.js';

export function cacheDeleteWaitMs(): number {
  return innerWaitCapMs('AWS::ElastiCache::CacheCluster', 'DELETE', 600_000);
}

/**
 * Scaling a node type can exceed 10 minutes; keep in sync with the type's UPDATE floor in
 * `slow-cc-operation-timeouts.ts`.
 */
export function nodeTypeModifyWaitMs(): number {
  return innerWaitCapMs('AWS::ElastiCache::CacheCluster', 'UPDATE', 60 * 60_000);
}

export const MODIFY_DROPPED_AFTER_MS = 2 * 60_000;

export const TERMINAL_CLUSTER_STATUSES: ReadonlySet<string> = new Set([
  'restore-failed',
  'incompatible-network',
]);

export function availabilityZonesNotCovered(a: readonly string[], b: readonly string[]): string[] {
  const remaining = [...b];
  const out: string[] = [];
  for (const az of a) {
    const i = remaining.indexOf(az);
    if (i >= 0) remaining.splice(i, 1);
    else out.push(az);
  }
  return out;
}

/**
 * As CloudFormation: keep the highest node ids, only in still-listed zones; return removals lowest
 * first. `undefined` if that needs a new-zone node.
 */
export function nodesToRemove(
  nodes: readonly { id: string | undefined; zone: string | undefined }[],
  desiredCount: number,
  desiredZones: readonly string[] | undefined
): string[] | undefined {
  const remainingZones = desiredZones === undefined ? undefined : [...desiredZones];
  const named = nodes.filter(
    (n): n is { id: string; zone: string | undefined } => n.id !== undefined
  );
  const keep = new Set<string>();
  const unnamed = nodes.length - named.length;
  const byIdDesc = [...named].sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  for (const node of byIdDesc) {
    if (keep.size + unnamed >= desiredCount) break;
    if (remainingZones === undefined) {
      keep.add(node.id);
      continue;
    }
    const i = node.zone === undefined ? -1 : remainingZones.indexOf(node.zone);
    if (i >= 0) {
      remainingZones.splice(i, 1);
      keep.add(node.id);
    }
  }
  if (keep.size + unnamed < desiredCount) return undefined;
  return named
    .map((n) => n.id)
    .filter((id) => !keep.has(id))
    .sort();
}

/** CloudFormation keeps the live value when these are removed, so cdkd sends nothing for them. */
export const KEPT_ON_REMOVAL = [
  'EngineVersion',
  'CacheParameterGroupName',
  'PreferredMaintenanceWindow',
  'SnapshotWindow',
  'IpDiscovery',
  'SnapshotRetentionLimit',
  'AutoMinorVersionUpgrade',
  'NotificationTopicArn',
  'VpcSecurityGroupIds',
  'TransitEncryptionEnabled',
  'PreferredAvailabilityZone',
] as const;

export const NOT_MODIFIABLE = new Set<string>([
  'TransitEncryptionEnabled',
  'PreferredAvailabilityZone',
]);

export const PLACEMENT_ON_REMOVAL = ['AZMode', 'PreferredAvailabilityZones'] as const;

export const removalWarnings = (
  logicalId: string,
  kept: readonly string[],
  placement: readonly string[],
  caller: 'deploy' | 'rollback'
): string[] => {
  const lines: string[] = [];
  const head = (names: readonly string[]): string =>
    safeMsg`${logicalId} (AWS::ElastiCache::CacheCluster): ${names.length === 1 ? 'property' : 'properties'} ${names.join(', ')}`;
  if (kept.length > 0) {
    const one = kept.length === 1;
    const fixed = kept.filter((name) => NOT_MODIFIABLE.has(name));
    const replaceNote =
      fixed.length === 0
        ? ''
        : safeMsg` (${fixed.join(', ')} ${fixed.length === 1 ? 'changes' : 'change'} only by replacing the cluster)`;
    lines.push(
      caller === 'rollback'
        ? `${head(kept)} ${one ? 'is' : 'are'} absent from the state being restored; the rollback sends nothing for ${one ? 'it' : 'them'}, so the cluster keeps the value it holds now.`
        : `${head(kept)} ${one ? 'was' : 'were'} removed from the template and ${one ? 'keeps its' : 'keep their'} current AWS value, as CloudFormation leaves ${one ? 'it' : 'them'}; cdkd sends nothing for a removed property. To change a value, declare it explicitly${replaceNote}.`
    );
  }
  if (placement.length > 0) {
    const one = placement.length === 1;
    lines.push(
      caller === 'rollback'
        ? `${head(placement)} ${one ? 'is' : 'are'} absent from the state being restored; the rollback leaves the cluster unchanged.`
        : `${head(placement)} ${one ? 'was' : 'were'} removed from the template; cdkd sends nothing for a removed property, so the nodes stay in their zones. CloudFormation updates a cross-az cluster, or a single-az one that keeps its zone list, in place. It replaces a memcached single-az cluster left with no zone, and cdkd plans that replacement too (go-to-k/cdkd#5558). To move the nodes, replace the cluster, for example by changing its logical ID.`
    );
  }
  return lines;
};
