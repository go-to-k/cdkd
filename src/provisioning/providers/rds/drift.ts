import { canonicalAssociatedRoles } from '../db-associated-roles.js';
import type { RDSProvider } from '../rds-provider.js';
import { REPLICA_SOURCE_KEYS, sameReplicaSource } from './read-replica.js';
import { POINT_IN_TIME_KEYS, declaresPointInTimeRestore } from './instance-pitr.js';
import {
  canonicalAdditionalStorageVolumes,
  withDeclaredVolumeMembers,
} from './additional-storage-volumes.js';
import {
  type ServerlessV2ScalingProps,
  CLUSTER_BOOLEAN_SCALARS,
  retentionPeriodValue,
} from './cluster-members.js';
import { type ClusterRestore, readClusterRestore, unusedRestoreKeys } from './cluster-restore.js';
import { withDeclaredReplicationKey } from './replication-kms-key.js';
import { coerceCfnBoolean } from '../../config-shape.js';

/**
 * go-to-k/cdkd#5639 / #5640: RDS answers the exported log types in its own
 * order, and the template's order means nothing to it; likewise the
 * associated IAM roles. Also what `unsettledAfterUpdate` compares by.
 */
export function getDriftUnorderedPaths(this: RDSProvider, resourceType: string): string[] {
  // go-to-k/cdkd#5640: an instance's processor features, in RDS's own order.
  if (resourceType === 'AWS::RDS::DBInstance') {
    return [
      'EnableCloudwatchLogsExports',
      'AssociatedRoles',
      'ProcessorFeatures',
      // go-to-k/cdkd#5640: keyed by VolumeName; RDS lists them in its own order.
      'AdditionalStorageVolumes',
    ];
  }
  // go-to-k/cdkd#8448: and the cluster's zones, in RDS's own order.
  return resourceType === 'AWS::RDS::DBCluster'
    ? ['EnableCloudwatchLogsExports', 'AssociatedRoles', 'AvailabilityZones']
    : [];
}

/**
 * Issue #5466: `readCurrentState` reads `SecondsUntilAutoPause`, which
 * DescribeDBClusters returns on a cluster with `MinCapacity` 0 even when no
 * template declares it (AWS's 300-second default; measured us-east-1,
 * 2026-10-28). On the `observedProperties` baseline the comparator walks the
 * key UNION, so a record captured before this member was read would report
 * it as drift; the path is compared only where the template declares it.
 *
 * go-to-k/cdkd#2762: a DB instance's `AllowMajorVersionUpgrade` and
 * `CertificateRotationRestart` are ModifyDBInstance flags RDS keeps nowhere,
 * so DescribeDBInstances never returns them. go-to-k/cdkd#5640: nor
 * `SourceRegion`, which RDS never receives (write-only).
 */
export function getDriftUnknownPaths(
  this: RDSProvider,
  resourceType: string,
  properties?: Record<string, unknown>
): string[] {
  if (resourceType === 'AWS::RDS::DBInstance') {
    // go-to-k/cdkd#5640: `UseDefaultProcessorFeatures` is write-only. The
    // live `ProcessorFeatures` is compared only where the bag declares a
    // non-empty list (RDS reports none for an empty one), so a baseline
    // captured before it was read reports no drift; anything else declared is
    // compared. With no bag (the post-update unsettled proof) it is not: that
    // comparison does not narrow the live list to the declared features
    // (`canonicalizeDriftPair`), so a partial declared list would never settle.
    const instanceUnknown = [
      'AllowMajorVersionUpgrade',
      'CertificateRotationRestart',
      'SourceRegion',
      'UseDefaultProcessorFeatures',
      // go-to-k/cdkd#8535: no DescribeDBInstances member (write-only in the
      // registry schema), so a template baseline compared them against nothing.
      'MasterUserPassword',
      'MasterUserAuthenticationType',
      // go-to-k/cdkd#5640: RestoreDBInstanceFromDBSnapshot inputs, never read back.
      'DBSnapshotIdentifier',
      'DBClusterSnapshotIdentifier',
      // go-to-k/cdkd#5640: RestoreDBInstanceToPointInTime inputs, never read back.
      ...POINT_IN_TIME_KEYS,
      // ...and a point-in-time restore's source keys, which RDS keeps no record
      // of (`ReadReplicaSource*` names a replica's only).
      ...(declaresPointInTimeRestore(properties)
        ? ['SourceDBInstanceIdentifier', 'SourceDBClusterIdentifier']
        : []),
    ];
    // go-to-k/cdkd#5640: an undeclared replication retention reads as the
    // instance's own BackupRetentionPeriod, which RDS applies by default, so
    // it is compared only where declared (and not with no bag).
    const retention = properties?.['AutomaticBackupReplicationRetentionPeriod'];
    const declared = properties?.['ProcessorFeatures'];
    // go-to-k/cdkd#5640: likewise the additional storage volumes, compared
    // only where the bag declares a non-empty list; with no bag (the
    // post-update unsettled proof) not at all, since that comparison does not
    // narrow a live volume to the members its entry declares
    // (`withDeclaredVolumeMembers`) and RDS lists its defaults.
    const volumes = properties?.['AdditionalStorageVolumes'];
    return [
      ...(volumes == null || (Array.isArray(volumes) && volumes.length === 0)
        ? ['AdditionalStorageVolumes']
        : []),
      ...instanceUnknown,
      ...(declared == null || (Array.isArray(declared) && declared.length === 0)
        ? ['ProcessorFeatures']
        : []),
      // Blank is unset, as the create and update read it (`backupReplicationOf`).
      ...(retention == null || retention === ''
        ? ['AutomaticBackupReplicationRetentionPeriod']
        : []),
      // go-to-k/cdkd#8510 / #8535: read back (the replicated backup's key; the
      // managed secret's presence), compared only where declared: RDS keys an
      // encrypted replication on its own, and manages no password by default.
      ...DECLARED_ONLY_INSTANCE_KEYS.filter((key) => !declares(properties, key)),
    ];
  }
  if (resourceType !== 'AWS::RDS::DBCluster') return [];
  // go-to-k/cdkd#5639: keys DescribeDBClusters does not return, so a
  // baseline taken from the recorded `properties` (an import whose readback
  // failed) would compare them against nothing.
  const neverRead = [
    'MasterUserAuthenticationType',
    // go-to-k/cdkd#8535: a password RDS never returns.
    'MasterUserPassword',
    // Write-only: a ModifyDBCluster input RDS applies to the instances.
    'DBInstanceParameterGroupName',
    // go-to-k/cdkd#5984: a CreateDBCluster input DescribeDBClusters has no member for.
    'WithExpressConfiguration',
    // go-to-k/cdkd#5639: RestoreDBClusterToPointInTime / FromSnapshot inputs, none read back.
    'SourceDBClusterIdentifier',
    'SourceDbClusterResourceId',
    'SnapshotIdentifier',
    'RestoreToTime',
    'RestoreType',
    'UseLatestRestorableTime',
    // RDS never receives it.
    'SourceRegion',
  ];
  // An absent or empty bag records nothing to scope by: the read-back members
  // RDS fills or another writer sets are not compared either.
  if (properties === undefined || Object.keys(properties).length === 0) {
    return [...neverRead, ...DECLARED_ONLY_CLUSTER_KEYS];
  }
  const scaling = properties?.['ServerlessV2ScalingConfiguration'] as
    | ServerlessV2ScalingProps
    | undefined;
  return [
    ...neverRead,
    ...undeclaredClusterKeys(properties),
    ...(scaling?.SecondsUntilAutoPause === undefined
      ? ['ServerlessV2ScalingConfiguration.SecondsUntilAutoPause']
      : []),
  ];
}

/**
 * go-to-k/cdkd#8448: DBCluster members `readCurrentState` reads back that are
 * compared only where the template declares them. RDS fills `EngineMode`
 * (`provisioned`) and the zones on every cluster; a CDK `GlobalCluster` made
 * with `SourceDBClusterIdentifier` makes the cluster a member its template
 * never names, and a global member reports its write forwarding request
 * (`false`) unasked. `ClusterScalabilityType` is create-only, read only when
 * RDS reports it.
 */
const DECLARED_ONLY_CLUSTER_KEYS = [
  'EngineMode',
  'AvailabilityZones',
  'GlobalClusterIdentifier',
  'ReplicationSourceIdentifier',
  'EnableGlobalWriteForwarding',
  'ClusterScalabilityType',
  // go-to-k/cdkd#8535: read as the managed secret's presence.
  'ManageMasterUserPassword',
] as const;

/** go-to-k/cdkd#8510 / #8535: the DBInstance counterpart of {@link DECLARED_ONLY_CLUSTER_KEYS}. */
const DECLARED_ONLY_INSTANCE_KEYS = [
  'AutomaticBackupReplicationKmsKeyId',
  'ManageMasterUserPassword',
] as const;

/** Whether a bag declares `key` with a value (blank is unset, as the create reads it). */
function declares(properties: Record<string, unknown> | undefined, key: string): boolean {
  const value = properties?.[key];
  return value != null && value !== '';
}

/**
 * The {@link DECLARED_ONLY_CLUSTER_KEYS} a bag does not declare (absent, blank,
 * or an empty zone list, which the create sends as nothing), plus those a
 * restore recorded in the bag did not apply (`unusedRestoreKeys`: it warns at
 * the create, and the restored cluster never held them).
 */
function undeclaredClusterKeys(properties: Record<string, unknown>): string[] {
  const out = DECLARED_ONLY_CLUSTER_KEYS.filter((key) => {
    const value = properties[key];
    return value == null || value === '' || (Array.isArray(value) && value.length === 0);
  }) as string[];
  let restore: ClusterRestore | undefined;
  try {
    restore = readClusterRestore(properties, 'AWS::RDS::DBCluster', '');
  } catch {
    // A malformed restore key: no deploy recorded one, so nothing to narrow.
    return out;
  }
  if (restore === undefined) return out;
  for (const key of unusedRestoreKeys(properties, restore)) {
    if ((DECLARED_ONLY_CLUSTER_KEYS as readonly string[]).includes(key) && !out.includes(key)) {
      out.push(key);
    }
  }
  return out;
}

/**
 * go-to-k/cdkd#5639: a raw CFn template may spell the DBCluster booleans as
 * `'true'` / `'false'` and the retention period, backtrack window, storage
 * size and IOPS as numeric strings, while
 * `readCurrentState` answers a boolean and a number. On a baseline taken
 * from the recorded `properties` (no `observedProperties`) the two would
 * read as drift; both sides fold to the readback's type. Anything else is
 * left as it is.
 *
 * go-to-k/cdkd#5639 / #5640: on both types, `AssociatedRoles` folds a
 * repeated entry and an empty `FeatureName`, which AWS never holds
 * (`canonicalAssociatedRoles`).
 */
export function canonicalizeDriftProperties(
  this: RDSProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::RDS::DBCluster' && resourceType !== 'AWS::RDS::DBInstance') {
    return properties;
  }
  let out: Record<string, unknown> | undefined;
  const set = (key: string, value: unknown): void => {
    out ??= { ...properties };
    out[key] = value;
  };
  if (Array.isArray(properties['AssociatedRoles'])) {
    set('AssociatedRoles', canonicalAssociatedRoles(properties['AssociatedRoles']));
  }
  if (resourceType !== 'AWS::RDS::DBCluster') {
    // go-to-k/cdkd#5640: a template's string volume sizes, as numbers.
    if (Array.isArray(properties['AdditionalStorageVolumes'])) {
      set(
        'AdditionalStorageVolumes',
        canonicalAdditionalStorageVolumes(properties['AdditionalStorageVolumes'])
      );
    }
    return out ?? properties;
  }
  for (const key of CLUSTER_BOOLEAN_SCALARS) {
    const value = properties[key];
    if (value === 'true' || value === 'false') set(key, value === 'true');
  }
  for (const key of [
    'PerformanceInsightsRetentionPeriod',
    'BacktrackWindow',
    'AllocatedStorage',
    'Iops',
  ]) {
    const value = properties[key];
    if (typeof value === 'string') {
      const parsed = retentionPeriodValue(value);
      if (typeof parsed === 'number') set(key, parsed);
    }
  }
  return out ?? properties;
}

/**
 * go-to-k/cdkd#5640: a read replica's source, per key (an instance's, or a
 * Multi-AZ DB cluster's). The readback is an ARN; a
 * record may hold a bare identifier or an ARN in another case. The two compare
 * as one source only when they name the same instance or cluster by (region,
 * account, name) (`sameReplicaSource`): the AWS side then takes the baseline's
 * spelling. A same-named source in
 * another region or account stays a difference. Both bags by identity
 * otherwise.
 */
export async function canonicalizeDriftPair(
  this: RDSProvider,
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties?: Record<string, unknown>
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  if (resourceType === 'AWS::RDS::DBCluster' || resourceType === 'AWS::RDS::DBInstance') {
    baseline = withDeclaredManagedPassword(baseline, properties);
  }
  if (resourceType === 'AWS::RDS::DBCluster') return clusterDriftPair.call(this, baseline, aws);
  if (resourceType === 'AWS::RDS::DBInstance') {
    aws = withDeclaredVolumeMembers(baseline, withDeclaredProcessorFeatures(baseline, aws));
    aws = await withDeclaredReplicationKey.call(this, baseline, aws);
  }
  if (resourceType !== 'AWS::RDS::DBInstance') return { baseline, aws };
  let region: string | undefined;
  for (const key of REPLICA_SOURCE_KEYS) {
    const recorded = baseline[key];
    const live = aws[key];
    if (typeof recorded !== 'string' || typeof live !== 'string' || recorded === live) continue;
    // A bare spelling resolves to this client's region. The account needs no
    // own scope: the readback is an ARN that carries it (`readCurrentState`
    // builds a same-region source from the replica's own ARN), so a record ARN
    // naming another account differs from it there.
    region ??= await this.getClient().config.region();
    if (sameReplicaSource(recorded, live, { region })) aws = { ...aws, [key]: recorded };
  }
  return { baseline, aws };
}

/**
 * go-to-k/cdkd#8535: `ManageMasterUserPassword` on the baseline side (which a
 * `drift --revert` sends), completed from the template's declared value:
 *
 * - a baseline captured before the read mapped it lacks the key, and drift
 *   compares no top-level key the baseline lacks, so it takes the declared
 *   value (as go-to-k/cdkd#8492 completes the S3 Tables storage class);
 * - a revert's desired bag is the live read overlaid with the baseline, so on
 *   such a baseline it carries the live `false` beside the recorded
 *   `MasterUserSecret` once the managed password was turned off out of band.
 *   A declared `true` beside that recorded secret restores management, the
 *   only call RDS takes the secret's KMS key on.
 *
 * Nothing is completed where the template declares no value.
 */
function withDeclaredManagedPassword(
  baseline: Record<string, unknown>,
  properties: Record<string, unknown> | undefined
): Record<string, unknown> {
  const declared = coerceCfnBoolean(properties?.['ManageMasterUserPassword']);
  if (declared === undefined) return baseline;
  const recorded = baseline['ManageMasterUserPassword'];
  if (recorded === undefined) return { ...baseline, ManageMasterUserPassword: declared };
  const secret = baseline['MasterUserSecret'];
  if (declared && recorded !== true && secret !== null && typeof secret === 'object') {
    return { ...baseline, ManageMasterUserPassword: true };
  }
  return baseline;
}

/**
 * go-to-k/cdkd#8448: a DBCluster's {@link DECLARED_ONLY_CLUSTER_KEYS}, on the
 * AWS side only (`drift --revert` sends the baseline this returns). A baseline
 * captured before `readCurrentState` read them lacks these top-level keys, and
 * the observed comparison walks the baseline's own top-level keys, so it
 * reports none of them until the next capture records them; it is not
 * completed from the template, whose provenance it cannot prove
 * (`late-read-paths.ts`, go-to-k/cdkd#8456).
 *
 * - RDS adds zones to a declared list (a third to a declared two): the live
 *   list keeps the zones the baseline names, so a declared zone the cluster
 *   lacks is still reported.
 * - The global cluster is one id in any case or as an ARN, as
 *   `liveGlobalClusterMembership` reads it; the replica source is one source by
 *   (region, account, name) (`sameReplicaSource`). The AWS side then takes the
 *   baseline's spelling.
 * - RDS reports no forwarding request on a cluster outside a global cluster:
 *   the recorded flag stands there (nothing reads it); and no scalability type
 *   on a `standard` one: a declared `standard`.
 */
async function clusterDriftPair(
  this: RDSProvider,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  let live = aws;
  const setLive = (key: string, value: unknown): void => {
    live = live === aws ? { ...aws } : live;
    live[key] = value;
  };
  const zones = baseline['AvailabilityZones'];
  const liveZones = aws['AvailabilityZones'];
  if (
    Array.isArray(zones) &&
    Array.isArray(liveZones) &&
    zones.every((zone) => typeof zone === 'string')
  ) {
    const names = new Set<unknown>(zones);
    const kept = (liveZones as unknown[]).filter((zone) => names.has(zone));
    if (kept.length !== liveZones.length) setLive('AvailabilityZones', kept);
  }
  const globalId = baseline['GlobalClusterIdentifier'];
  const liveGlobalId = aws['GlobalClusterIdentifier'];
  if (
    typeof globalId === 'string' &&
    typeof liveGlobalId === 'string' &&
    globalId !== liveGlobalId &&
    globalClusterIdOf(globalId) === globalClusterIdOf(liveGlobalId)
  ) {
    setLive('GlobalClusterIdentifier', globalId);
  }
  const source = baseline['ReplicationSourceIdentifier'];
  const liveSource = aws['ReplicationSourceIdentifier'];
  if (typeof source === 'string' && typeof liveSource === 'string' && source !== liveSource) {
    const region = await this.getClient().config.region();
    if (sameReplicaSource(source, liveSource, { region })) {
      setLive('ReplicationSourceIdentifier', source);
    }
  }
  // Outside any global cluster RDS reports no forwarding request: nothing to
  // compare there, whichever flag the baseline records (a template keeping
  // `true` after dropping its membership). A declared membership the cluster
  // left still reads as GlobalClusterIdentifier drift.
  if (
    typeof baseline['EnableGlobalWriteForwarding'] === 'boolean' &&
    !Object.hasOwn(aws, 'EnableGlobalWriteForwarding') &&
    !Object.hasOwn(aws, 'GlobalClusterIdentifier')
  ) {
    setLive('EnableGlobalWriteForwarding', baseline['EnableGlobalWriteForwarding']);
  }
  // RDS reports no scalability type on a `standard` cluster (measured).
  if (
    baseline['ClusterScalabilityType'] === 'standard' &&
    !Object.hasOwn(aws, 'ClusterScalabilityType')
  ) {
    setLive('ClusterScalabilityType', 'standard');
  }
  return { baseline, aws: live };
}

/** A global cluster id in any spelling AWS takes: an ARN ends in it, and case does not count. */
function globalClusterIdOf(id: string): string {
  return (id.split(':').pop() ?? id).toLowerCase();
}

/**
 * go-to-k/cdkd#5640: RDS lists every processor feature of the class, while a
 * template may declare only some (`threadsPerCore` alone): the live list keeps
 * the features the baseline names, so a declared value that differs still
 * reads as drift and an undeclared one never does. A baseline or live side
 * that is not a list of named entries is left as it is.
 */
function withDeclaredProcessorFeatures(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  const declared = baseline['ProcessorFeatures'];
  const live = aws['ProcessorFeatures'];
  if (!Array.isArray(declared) || !Array.isArray(live)) return aws;
  const names = new Set<unknown>();
  for (const item of declared as unknown[]) {
    if (item === null || typeof item !== 'object') return aws;
    names.add((item as Record<string, unknown>)['Name']);
  }
  const kept = (live as unknown[]).filter(
    (item) =>
      item !== null &&
      typeof item === 'object' &&
      names.has((item as Record<string, unknown>)['Name'])
  );
  return kept.length === live.length ? aws : { ...aws, ProcessorFeatures: kept };
}

/** The post-update proof (#5380) compares through the same normalization. */
export function canonicalizeUnsettledProperties(
  this: RDSProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  return this.canonicalizeDriftProperties(resourceType, properties);
}
