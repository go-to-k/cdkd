import { isDeepStrictEqual } from 'node:util';
import type { UpdateContext } from '../../../types/resource.js';

/**
 * ModifyDBInstance refuses these on a cluster member, so a change read there is the cluster's. Add a
 * key only once that refusal is measured.
 */
const CLUSTER_MANAGED_MEMBER_KEYS = [
  'AllocatedStorage',
  'BackupRetentionPeriod',
  'DatabaseInsightsMode',
  'DeletionProtection',
  'EnableCloudwatchLogsExports',
  'EnableIAMDatabaseAuthentication',
  'EngineVersion',
  'Iops',
  'MasterUserSecret',
  'NetworkType',
  'Port',
  'PreferredBackupWindow',
  'StorageType',
  'VPCSecurityGroups',
] as const;

/** Empty unless `properties` declares the instance a cluster member. */
export function clusterManagedMemberKeys(properties: Record<string, unknown>): readonly string[] {
  const cluster = properties['DBClusterIdentifier'];
  return cluster == null || cluster === '' ? [] : CLUSTER_MANAGED_MEMBER_KEYS;
}

/** A revert's bag is the whole readback, so an unchanged one must be left out of the call. */
export function withoutUnchangedClusterKeys(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): Record<string, unknown> {
  if (context?.desiredFromAwsReadback !== true) return properties;
  const out = { ...properties };
  for (const key of clusterManagedMemberKeys(properties)) {
    if (isDeepStrictEqual(properties[key], previousProperties[key])) delete out[key];
  }
  return out;
}
