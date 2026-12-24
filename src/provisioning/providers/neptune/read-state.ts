import type { NeptuneProvider } from '../neptune-provider.js';
import { DescribeDBSubnetGroupsCommand, ListTagsForResourceCommand } from '@aws-sdk/client-neptune';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import type { ReadCurrentStateContext, ResourceNotFound } from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { isUsableAttemptedName } from '../../../state/unsettled-properties.js';
import {
  associatedRolesNamed,
  associatedRolesReadback,
  canonicalAssociatedRoles,
} from '../db-associated-roles.js';
import {
  holdsPendingValue,
  ignoredRestoreKeys,
  isUnmovingDbStatus,
  readClusterRestore,
  stringList,
} from './shared.js';
import { overlayOwnPendingValues } from '../db-transition.js';
import { liveZonesNamed } from '../docdb/cluster-drift.js';
import { rethrowIfThrottled } from '../../../deployment/guard-read-retry.js';

/**
 * Compare AvailabilityZones only where declared: Neptune adds zones to a declared list and fills
 * one on every cluster, and a point-in-time restore ignores it.
 */
export function getDriftUnknownPaths(
  this: NeptuneProvider,
  resourceType: string,
  properties?: Record<string, unknown>
): string[] {
  if (resourceType === 'AWS::Neptune::DBCluster') {
    return [
      'DBInstanceParameterGroupName',
      'RestoreToTime',
      'RestoreType',
      'SnapshotIdentifier',
      'SourceDBClusterIdentifier',
      'UseLatestRestorableTime',
      ...(zonesDeclared(properties) ? [] : ['AvailabilityZones']),
    ];
  }
  if (resourceType === 'AWS::Neptune::DBInstance') return ['AllowMajorVersionUpgrade'];
  return [];
}

function zonesDeclared(properties: Record<string, unknown> | undefined): boolean {
  const zones = properties?.['AvailabilityZones'];
  if (!Array.isArray(zones) || zones.length === 0) return false;
  try {
    return !ignoredRestoreKeys(readClusterRestore(properties!, '', '')).includes(
      'AvailabilityZones'
    );
  } catch {
    return true;
  }
}

export function getDriftUnorderedPaths(this: NeptuneProvider, resourceType: string): string[] {
  return resourceType === 'AWS::Neptune::DBCluster'
    ? ['AssociatedRoles', 'EnableCloudwatchLogsExports', 'VpcSecurityGroupIds', 'AvailabilityZones']
    : [];
}

export async function canonicalizeDriftPair(
  this: NeptuneProvider,
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  if (resourceType !== 'AWS::Neptune::DBCluster') return { baseline, aws };
  const zones = liveZonesNamed(baseline['AvailabilityZones'], aws['AvailabilityZones']);
  return zones === undefined
    ? { baseline, aws }
    : { baseline, aws: { ...aws, AvailabilityZones: zones } };
}

/** AWS holds one association per role and feature and no empty `FeatureName`. */
export function canonicalizeDriftProperties(
  this: NeptuneProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::Neptune::DBCluster') return properties;
  const out = { ...properties };
  if (Array.isArray(out['AssociatedRoles'])) {
    out['AssociatedRoles'] = canonicalAssociatedRoles(out['AssociatedRoles']);
  }
  const logs = out['EnableCloudwatchLogsExports'];
  if (Array.isArray(logs) && stringList(logs) !== undefined) {
    out['EnableCloudwatchLogsExports'] = [...new Set(logs as string[])];
  }
  return out;
}

export function canonicalizeUnsettledProperties(
  this: NeptuneProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  return this.canonicalizeDriftProperties(resourceType, properties);
}

/**
 * Keep only list entries the record, template or an earlier attempt names, or convergence would
 * detach out-of-band additions.
 */
export async function readUnsettled(
  this: NeptuneProvider,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  names: ReadonlySet<string>,
  recordedProperties?: Record<string, unknown>,
  desiredProperties?: Record<string, unknown>,
  attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const live = await this.readCurrentState(physicalId, logicalId, resourceType);
  if (resourceType !== 'AWS::Neptune::DBCluster') return live;
  if (live === undefined || live === RESOURCE_NOT_FOUND) return live;
  const attempted = (key: string): string[] =>
    [...(attemptedItems?.get(key) ?? [])].filter(isUsableAttemptedName);
  const out = { ...live };
  if (names.has('AssociatedRoles')) {
    out['AssociatedRoles'] = associatedRolesNamed(
      live['AssociatedRoles'],
      recordedProperties?.['AssociatedRoles'],
      desiredProperties?.['AssociatedRoles'],
      attemptedItems?.get('AssociatedRoles')
    );
  }
  if (names.has('EnableCloudwatchLogsExports')) {
    const named = new Set([
      ...(stringList(recordedProperties?.['EnableCloudwatchLogsExports']) ?? []),
      ...(stringList(desiredProperties?.['EnableCloudwatchLogsExports']) ?? []),
      ...attempted('EnableCloudwatchLogsExports'),
    ]);
    out['EnableCloudwatchLogsExports'] = (
      (live['EnableCloudwatchLogsExports'] ?? []) as string[]
    ).filter((type) => named.has(type));
  }
  return out;
}

/**
 * After a successful update report nothing: the caller's comparison of values with the template is
 * the proof.
 */
export async function unsettledInTransition(
  this: NeptuneProvider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  names: ReadonlySet<string>,
  _recordedProperties?: Record<string, unknown>,
  desiredProperties?: Record<string, unknown>
): Promise<ReadonlySet<string>> {
  if (desiredProperties !== undefined) return new Set();
  try {
    if (resourceType === 'AWS::Neptune::DBCluster') {
      const cluster = await this.describeDBCluster(physicalId);
      const settled =
        isUnmovingDbStatus(cluster?.Status) && !holdsPendingValue(cluster?.PendingModifiedValues);
      return settled ? new Set() : names;
    }
    if (resourceType === 'AWS::Neptune::DBInstance') {
      const instance = await this.describeDBInstance(physicalId);
      const settled =
        isUnmovingDbStatus(instance?.DBInstanceStatus) &&
        !holdsPendingValue(instance?.PendingModifiedValues);
      return settled ? new Set() : names;
    }
    return new Set();
  } catch (error) {
    rethrowIfThrottled(error);
    return names;
  }
}

export async function readCurrentState(
  this: NeptuneProvider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  switch (resourceType) {
    case 'AWS::Neptune::DBInstance':
      return this.readCurrentStateDBInstance(physicalId, properties, context);
    case 'AWS::Neptune::DBCluster':
      return this.readCurrentStateDBCluster(physicalId, properties, context);
    case 'AWS::Neptune::DBSubnetGroup':
      return this.readCurrentStateDBSubnetGroup(physicalId);
    default:
      return undefined;
  }
}

export async function readCurrentStateDBInstance(
  this: NeptuneProvider,
  physicalId: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let inst;
  try {
    inst = await this.describeDBInstance(physicalId);
  } catch (err) {
    // Only the fault NAME proves the resource is gone; the looser message match means "cannot
    // tell".
    if ((err as { name?: unknown } | null)?.name === 'DBInstanceNotFoundFault')
      return RESOURCE_NOT_FOUND;
    if (this.isNotFoundError(err, 'DBInstanceNotFoundFault')) return undefined;
    throw err;
  }
  if (!inst) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {};
  if (inst.DBInstanceIdentifier !== undefined) {
    result['DBInstanceIdentifier'] = inst.DBInstanceIdentifier;
  }
  if (inst.DBInstanceClass !== undefined) result['DBInstanceClass'] = inst.DBInstanceClass;
  if (inst.DBClusterIdentifier !== undefined) {
    result['DBClusterIdentifier'] = inst.DBClusterIdentifier;
  }
  if (inst.DBSubnetGroup?.DBSubnetGroupName !== undefined) {
    result['DBSubnetGroupName'] = inst.DBSubnetGroup.DBSubnetGroupName;
  }
  if (inst.AvailabilityZone !== undefined) result['AvailabilityZone'] = inst.AvailabilityZone;
  if (inst.PreferredMaintenanceWindow !== undefined) {
    result['PreferredMaintenanceWindow'] = inst.PreferredMaintenanceWindow;
  }
  if (inst.AutoMinorVersionUpgrade !== undefined) {
    result['AutoMinorVersionUpgrade'] = inst.AutoMinorVersionUpgrade;
  }
  if (inst.DeletionProtection !== undefined) {
    result['DeletionProtection'] = inst.DeletionProtection;
  }
  if (inst.PubliclyAccessible !== undefined) {
    result['PubliclyAccessible'] = inst.PubliclyAccessible;
  }
  const pg = inst.DBParameterGroups?.[0]?.DBParameterGroupName;
  if (pg !== undefined) result['DBParameterGroupName'] = pg;

  if (inst.DBInstanceArn) await this.attachTags(result, inst.DBInstanceArn);
  overlayOwnPendingValues(result, inst.PendingModifiedValues, properties, context);
  return result;
}

export async function readCurrentStateDBCluster(
  this: NeptuneProvider,
  physicalId: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let cluster;
  try {
    cluster = await this.describeDBCluster(physicalId);
  } catch (err) {
    if ((err as { name?: unknown } | null)?.name === 'DBClusterNotFoundFault')
      return RESOURCE_NOT_FOUND;
    if (this.isNotFoundError(err, 'DBClusterNotFoundFault')) return undefined;
    throw err;
  }
  if (!cluster) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {};
  if (cluster.DBClusterIdentifier !== undefined) {
    result['DBClusterIdentifier'] = cluster.DBClusterIdentifier;
  }
  if (cluster.EngineVersion !== undefined) result['EngineVersion'] = cluster.EngineVersion;
  // Emit both, so drift works for state that records either `DBPort` or the legacy `Port`.
  if (cluster.Port !== undefined) {
    result['Port'] = cluster.Port;
    result['DBPort'] = cluster.Port;
  }
  result['VpcSecurityGroupIds'] = (cluster.VpcSecurityGroups ?? [])
    .map((sg) => sg.VpcSecurityGroupId)
    .filter((id): id is string => !!id);
  if (cluster.DBSubnetGroup !== undefined) result['DBSubnetGroupName'] = cluster.DBSubnetGroup;
  if (cluster.StorageEncrypted !== undefined) {
    result['StorageEncrypted'] = cluster.StorageEncrypted;
  }
  if (cluster.KmsKeyId !== undefined) result['KmsKeyId'] = cluster.KmsKeyId;
  if (cluster.BackupRetentionPeriod !== undefined) {
    result['BackupRetentionPeriod'] = cluster.BackupRetentionPeriod;
  }
  if (cluster.PreferredBackupWindow !== undefined) {
    result['PreferredBackupWindow'] = cluster.PreferredBackupWindow;
  }
  if (cluster.PreferredMaintenanceWindow !== undefined) {
    result['PreferredMaintenanceWindow'] = cluster.PreferredMaintenanceWindow;
  }
  if (cluster.DBClusterParameterGroup !== undefined) {
    result['DBClusterParameterGroupName'] = cluster.DBClusterParameterGroup;
  }
  if (cluster.IAMDatabaseAuthenticationEnabled !== undefined) {
    result['IamAuthEnabled'] = cluster.IAMDatabaseAuthenticationEnabled;
  }
  if (cluster.DeletionProtection !== undefined) {
    result['DeletionProtection'] = cluster.DeletionProtection;
  }
  if (cluster.CopyTagsToSnapshot !== undefined) {
    result['CopyTagsToSnapshot'] = cluster.CopyTagsToSnapshot;
  }
  if (cluster.NetworkType !== undefined) result['NetworkType'] = cluster.NetworkType;
  const { MinCapacity: min, MaxCapacity: max } = cluster.ServerlessV2ScalingConfiguration ?? {};
  if (min !== undefined || max !== undefined) {
    result['ServerlessScalingConfiguration'] = {
      ...(min !== undefined && { MinCapacity: min }),
      ...(max !== undefined && { MaxCapacity: max }),
    };
  }
  // Always a list, so a role or log type lost out of band reads as a change.
  result['EnableCloudwatchLogsExports'] = cluster.EnabledCloudwatchLogsExports ?? [];
  result['AssociatedRoles'] = associatedRolesReadback(cluster.AssociatedRoles);
  if (cluster.AvailabilityZones !== undefined && cluster.AvailabilityZones.length > 0) {
    result['AvailabilityZones'] = [...cluster.AvailabilityZones];
  }
  if (cluster.DBClusterArn) await this.attachTags(result, cluster.DBClusterArn);
  overlayOwnPendingValues(result, cluster.PendingModifiedValues, properties, context);
  return result;
}

export async function readCurrentStateDBSubnetGroup(
  this: NeptuneProvider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let resp: {
    DBSubnetGroups?: Array<{
      DBSubnetGroupName?: string;
      DBSubnetGroupArn?: string;
      DBSubnetGroupDescription?: string;
      Subnets?: Array<{ SubnetIdentifier?: string }>;
    }>;
  };
  try {
    resp = (await this.getClient().send(
      new DescribeDBSubnetGroupsCommand({ DBSubnetGroupName: physicalId })
    )) as unknown as typeof resp;
  } catch (err) {
    if ((err as { name?: unknown } | null)?.name === 'DBSubnetGroupNotFoundFault')
      return RESOURCE_NOT_FOUND;
    if (this.isNotFoundError(err, 'DBSubnetGroupNotFoundFault')) return undefined;
    throw err;
  }
  const sg = resp.DBSubnetGroups?.[0];
  if (!sg) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {};
  if (sg.DBSubnetGroupName !== undefined) result['DBSubnetGroupName'] = sg.DBSubnetGroupName;
  if (sg.DBSubnetGroupDescription !== undefined) {
    result['DBSubnetGroupDescription'] = sg.DBSubnetGroupDescription;
  }
  result['SubnetIds'] = (sg.Subnets ?? [])
    .map((s) => s.SubnetIdentifier)
    .filter((id): id is string => !!id);
  if (sg.DBSubnetGroupArn) await this.attachTags(result, sg.DBSubnetGroupArn);
  return result;
}

const TAGGED_RESOURCE_NOT_FOUND_FAULTS: ReadonlySet<string> = new Set([
  'DBInstanceNotFoundFault',
  'DBClusterNotFoundFault',
  'DBSubnetGroupNotFoundFault',
]);

/**
 * Only a not-found fault by NAME omits Tags; other failures throw so drift reports the resource as
 * not compared.
 */
export async function attachTags(
  this: NeptuneProvider,
  result: Record<string, unknown>,
  arn: string
): Promise<void> {
  try {
    const tagsResp = await this.getClient().send(
      new ListTagsForResourceCommand({ ResourceName: arn })
    );
    const tags = normalizeAwsTagsToCfn(tagsResp.TagList);
    result['Tags'] = tags;
  } catch (err) {
    const name = (err as { name?: unknown } | null)?.name;
    if (typeof name !== 'string' || !TAGGED_RESOURCE_NOT_FOUND_FAULTS.has(name)) throw err;
    this.logger.debug(
      `Neptune ListTagsForResource(${arn}) failed: ${describeAwsFailure(err).detail}`
    );
  }
}
