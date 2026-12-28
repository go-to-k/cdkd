import { isDeepStrictEqual } from 'node:util';
import type { DBCluster } from '@aws-sdk/client-rds';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import type { UpdateContext } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { isReadableResourceEntry } from '../../../state/malformed-resources-bag.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { hasOwnKey, ownValue } from '../../../utils/own-keys.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { isCapturedEmpty } from '../../cc-unset-at-capture.js';
import { undeclaredWrittenDriftKeys } from '../../undeclared-unset-recapture.js';
import type { RDSProvider } from '../rds-provider.js';

/**
 * Member key to cluster key. ModifyDBInstance refuses these on a cluster member, so a change read
 * there is the cluster's. Add a key only once that refusal is measured.
 */
const CLUSTER_KEY_OF_MEMBER_KEY = {
  AllocatedStorage: 'AllocatedStorage',
  BackupRetentionPeriod: 'BackupRetentionPeriod',
  DatabaseInsightsMode: 'DatabaseInsightsMode',
  DeletionProtection: 'DeletionProtection',
  EnableCloudwatchLogsExports: 'EnableCloudwatchLogsExports',
  EnableIAMDatabaseAuthentication: 'EnableIAMDatabaseAuthentication',
  EngineVersion: 'EngineVersion',
  Iops: 'Iops',
  MasterUserSecret: 'MasterUserSecret',
  NetworkType: 'NetworkType',
  PerformanceInsightsRetentionPeriod: 'PerformanceInsightsRetentionPeriod',
  Port: 'Port',
  PreferredBackupWindow: 'PreferredBackupWindow',
  StorageType: 'StorageType',
  VPCSecurityGroups: 'VpcSecurityGroupIds',
} as const;

export const CLUSTER_MANAGED_MEMBER_KEYS: readonly string[] =
  Object.keys(CLUSTER_KEY_OF_MEMBER_KEY);

/** RDS ignores the case of an identifier. */
function clusterOf(live: Record<string, unknown>): string | undefined {
  const cluster = ownValue(live, 'DBClusterIdentifier');
  return typeof cluster === 'string' && cluster !== '' ? cluster.toLowerCase() : undefined;
}

/**
 * Drift walks the keys of the baseline, or of the declaration without one. A cluster without a
 * Performance Insights retention holds none, and its instances set their own.
 */
function comparedOnCluster(cluster: ResourceState, key: string): boolean {
  const declared = hasOwnKey(cluster.properties ?? {}, key);
  const baseline = cluster.observedProperties;
  if (baseline === undefined) return declared;
  if (!hasOwnKey(baseline, key)) return false;
  return (
    declared ||
    (!isCapturedEmpty(baseline[key]) && !undeclaredWrittenDriftKeys(cluster).includes(key))
  );
}

type OwnStackResources = Readonly<Record<string, ResourceState>> | undefined;

/** By the live membership: a restore ignores a declared `DBClusterIdentifier`. */
function ownStackCluster(
  live: Record<string, unknown>,
  ownStackResources: OwnStackResources
): { logicalId: string; record: ResourceState } | undefined {
  const identifier = clusterOf(live);
  if (identifier === undefined) return undefined;
  const found = Object.entries(ownStackResources ?? {}).find(
    ([, entry]) =>
      isReadableResourceEntry(entry) &&
      entry.resourceType === 'AWS::RDS::DBCluster' &&
      typeof entry.physicalId === 'string' &&
      entry.physicalId.toLowerCase() === identifier
  );
  return found && { logicalId: found[0], record: found[1] };
}

/** The undeclared settings of a cluster member that drift reports on its cluster instead. */
export function keysReportedOnCluster(
  member: Pick<ResourceState, 'resourceType' | 'properties'>,
  live: Record<string, unknown>,
  ownStackResources: OwnStackResources
): string[] {
  if (member.resourceType !== 'AWS::RDS::DBInstance') return [];
  const cluster = ownStackCluster(live, ownStackResources)?.record;
  if (cluster === undefined) return [];
  return Object.entries(CLUSTER_KEY_OF_MEMBER_KEY)
    .filter(
      ([key, clusterKey]) =>
        !hasOwnKey(member.properties ?? {}, key) && comparedOnCluster(cluster, clusterKey)
    )
    .map(([key]) => key);
}

/** ModifyDBInstance sets this one on the cluster too. */
const WRITTEN_THROUGH_KEY = 'AutoMinorVersionUpgrade';

/** The cluster of the same stack that a revert of the member's `changes` writes as well. */
export function clusterWrittenThrough(
  member: { resourceType: string; changes: readonly { path: string; stateValue: unknown }[] },
  live: Record<string, unknown>,
  ownStackResources: OwnStackResources
): { logicalId: string; key: string; written: unknown; differs: boolean } | undefined {
  if (member.resourceType !== 'AWS::RDS::DBInstance') return undefined;
  const written = member.changes.find(({ path }) => path === WRITTEN_THROUGH_KEY)?.stateValue;
  if (written == null) return undefined;
  const cluster = ownStackCluster(live, ownStackResources);
  if (cluster === undefined) return undefined;
  const { observedProperties, properties } = cluster.record;
  const recorded =
    ownValue(observedProperties ?? {}, WRITTEN_THROUGH_KEY) ??
    ownValue(properties ?? {}, WRITTEN_THROUGH_KEY);
  return {
    logicalId: cluster.logicalId,
    key: WRITTEN_THROUGH_KEY,
    written,
    differs: recorded != null && spelled(recorded) !== spelled(written),
  };
}

/** A revert's bag is the whole readback, so an unchanged one must be left out of the call. */
export function withoutUnchangedClusterKeys(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): Record<string, unknown> {
  if (context?.desiredFromAwsReadback !== true || clusterOf(previousProperties) === undefined) {
    return properties;
  }
  const out = { ...properties };
  for (const key of CLUSTER_MANAGED_MEMBER_KEYS) {
    if (isDeepStrictEqual(properties[key], previousProperties[key])) delete out[key];
  }
  return out;
}

const spelled = (value: unknown): string =>
  Array.isArray(value)
    ? JSON.stringify(value.map(String).sort())
    : typeof value === 'object'
      ? JSON.stringify(value)
      : String(value);

/** RDS refuses the whole call for one of these, naming no cluster. */
export async function refuseClusterManagedRevert(
  this: RDSProvider,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  physicalId: string,
  context: UpdateContext | undefined
): Promise<void> {
  const cluster = clusterOf(previousProperties);
  if (context?.desiredFromAwsReadback !== true || cluster === undefined) return;
  let changed = CLUSTER_MANAGED_MEMBER_KEYS.filter(
    (key) =>
      properties[key] != null && spelled(properties[key]) !== spelled(previousProperties[key])
  );
  const retention = 'PerformanceInsightsRetentionPeriod';
  if (changed.includes(retention)) {
    // Without a retention on the cluster, the instance sets its own.
    let live: DBCluster | undefined;
    try {
      live = await this.describeDBCluster(cluster);
      if (live === undefined) throw new Error('RDS returned no description of it');
    } catch (error) {
      throw this.wrapCaughtError(
        context.maskSecrets,
        error,
        (text) =>
          new ProvisioningError(
            safeMsg`${resourceType} ${logicalId}: could not read its DB cluster ${cluster}, which may manage ${retention}, so nothing was sent: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            error instanceof Error ? error : undefined
          )
      );
    }
    if (live.PerformanceInsightsRetentionPeriod === undefined) {
      changed = changed.filter((key) => key !== retention);
    }
  }
  if (changed.length === 0) return;
  throw markNonRetryable(
    new ProvisioningError(
      safeMsg`${resourceType} ${logicalId}: drift --revert cannot restore ${changed.join(', ')} on this instance: its DB cluster ${cluster} manages it, and RDS refuses the change on a member. Change it on the cluster, or record the live value with ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))}`,
      resourceType,
      logicalId,
      physicalId
    )
  );
}
