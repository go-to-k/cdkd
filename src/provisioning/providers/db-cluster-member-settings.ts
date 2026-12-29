import { isDeepStrictEqual } from 'node:util';
import type { ResourceUpdateResult, UpdateContext } from '../../types/resource.js';

/** Settings of the cluster that a read of its instance repeats; the cluster's own update moves them. */
const CLUSTER_SETTINGS = [
  'EngineVersion',
  'Port',
  'VPCSecurityGroups',
  'EnableIAMDatabaseAuthentication',
  'DeletionProtection',
  'BackupRetentionPeriod',
  'PreferredBackupWindow',
  'NetworkType',
  'StorageType',
] as const;

/**
 * What an instance's update may send. For an instance of a cluster `sends` is false for an
 * unchanged value, which AWS refuses like a changed one. A drift revert, whose values come from a
 * live read, leaves a changed cluster setting to the cluster's revert (`withheld`).
 */
export function clusterMemberUpdate(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): {
  properties: Record<string, unknown>;
  withheld: ResourceUpdateResult['withheld'];
  sends: (key: (typeof CLUSTER_SETTINGS)[number]) => boolean;
} {
  if (!properties['DBClusterIdentifier']) {
    return { properties, withheld: undefined, sends: () => true };
  }
  const changed = (key: string): boolean =>
    !isDeepStrictEqual(properties[key], previousProperties[key]);
  const left =
    context?.desiredFromAwsReadback === true ? CLUSTER_SETTINGS.filter((key) => changed(key)) : [];
  if (left.length === 0) return { properties, withheld: undefined, sends: changed };
  const kept = { ...properties };
  for (const key of left) kept[key] = previousProperties[key];
  const reason =
    'it is a setting of the DB cluster, and the instance follows once the cluster is reverted.';
  return {
    properties: kept,
    withheld: left.map((path) => ({ path, reason })),
    sends: (key) => !isDeepStrictEqual(kept[key], previousProperties[key]),
  };
}
