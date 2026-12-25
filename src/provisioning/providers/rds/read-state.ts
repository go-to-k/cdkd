import { DescribeDBClustersCommand, DescribeDBInstancesCommand } from '@aws-sdk/client-rds';
import { resolveExplicitPhysicalId } from '../../import-helpers.js';
import type {
  ReadCurrentStateContext,
  ResourceImportInput,
  ResourceImportResult,
  ResourceIdentityVerdict,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { dbInstanceAttributes } from './instance-attributes.js';
import { dbClusterAttributes } from './cluster-attributes.js';
import { associatedRolesNamed, associatedRolesReadback } from '../db-associated-roles.js';
import type { RDSProvider } from '../rds-provider.js';
import { replicatedBackup } from './calls.js';
import { liveLogExports, liveProcessorFeatures } from './instance-members.js';
import { readAdditionalStorageVolumes } from './additional-storage-volumes.js';
import { isDbIdentifier } from './shared.js';
import { pendingMovedAttributeKeys } from './instance-moved-attributes.js';
import { clusterNetworkingReadback } from './cluster-networking.js';
import {
  dropsManagedPassword,
  holdsPendingValue,
  isUnmovingDbStatus,
  overlayOwnPendingValues,
} from '../db-transition.js';

/**
 * Keeps only recorded, templated or attempted roles: convergence would detach any other role
 * attached out of band.
 */
export async function readUnsettled(
  this: RDSProvider,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  names: ReadonlySet<string>,
  recordedProperties?: Record<string, unknown>,
  desiredProperties?: Record<string, unknown>,
  attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const live = await this.readCurrentState(physicalId, logicalId, resourceType);
  if (live === undefined || live === RESOURCE_NOT_FOUND) return live;
  if (!names.has('AssociatedRoles')) return live;
  return {
    ...live,
    AssociatedRoles: associatedRolesNamed(
      live['AssociatedRoles'],
      recordedProperties?.['AssociatedRoles'],
      desiredProperties?.['AssociatedRoles'],
      attemptedItems?.get('AssociatedRoles')
    ),
  };
}

export async function readCurrentState(
  this: RDSProvider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  switch (resourceType) {
    case 'AWS::RDS::DBInstance':
      return this.readCurrentStateDBInstance(physicalId, properties, context);
    case 'AWS::RDS::DBCluster':
      return this.readCurrentStateDBCluster(physicalId, properties, context);
    case 'AWS::RDS::DBSubnetGroup':
      return this.readCurrentStateDBSubnetGroup(physicalId);
    default:
      return undefined;
  }
}

export async function isSameResource(
  this: RDSProvider,
  journaledPhysicalId: string,
  record: { physicalId: string },
  resourceType: string,
  context: { expectedRegion: string }
): Promise<ResourceIdentityVerdict> {
  if (resourceType !== 'AWS::RDS::DBCluster' && resourceType !== 'AWS::RDS::DBInstance') {
    return 'unknown';
  }
  if (!isDbIdentifier(journaledPhysicalId) || !isDbIdentifier(record.physicalId)) {
    return 'unknown';
  }
  if (journaledPhysicalId.toLowerCase() === record.physicalId.toLowerCase()) return 'same';
  const clientRegion = await this.getClient().config.region();
  if (clientRegion !== context.expectedRegion) return 'unknown';
  const recordResourceId = await this.readDbResourceIdIfExists(resourceType, record.physicalId);
  if (recordResourceId === undefined) return 'unknown';
  const journaledResourceId = await this.readDbResourceIdIfExists(
    resourceType,
    journaledPhysicalId
  );
  if (journaledResourceId === undefined) return 'different';
  return journaledResourceId === recordResourceId ? 'same' : 'different';
}

export async function resourceIdentity(
  this: RDSProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
): Promise<string | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::RDS::DBCluster' && resourceType !== 'AWS::RDS::DBInstance') {
    return undefined;
  }
  if (!isDbIdentifier(physicalId)) return undefined;
  const clientRegion = await this.getClient().config.region();
  if (clientRegion !== context.expectedRegion) return undefined;
  const live = await this.readDbResourceIdIfExists(resourceType, physicalId);
  return live === undefined ? RESOURCE_NOT_FOUND : live;
}

/**
 * Only the not-found fault name or an empty list means gone; any other failure throws, so "could
 * not read" never reads as gone.
 */
export async function readDbResourceIdIfExists(
  this: RDSProvider,
  resourceType: 'AWS::RDS::DBCluster' | 'AWS::RDS::DBInstance',
  identifier: string
): Promise<string | undefined> {
  const isCluster = resourceType === 'AWS::RDS::DBCluster';
  let found: { identifier: string | undefined; resourceId: string | undefined } | undefined;
  try {
    if (isCluster) {
      const cluster = await this.describeDBCluster(identifier);
      found = cluster && {
        identifier: cluster.DBClusterIdentifier,
        resourceId: cluster.DbClusterResourceId,
      };
    } else {
      const instance = await this.describeDBInstance(identifier);
      found = instance && {
        identifier: instance.DBInstanceIdentifier,
        resourceId: instance.DbiResourceId,
      };
    }
  } catch (error) {
    const notFound = isCluster ? 'DBClusterNotFoundFault' : 'DBInstanceNotFoundFault';
    if ((error as { name?: unknown } | null)?.name === notFound) return undefined;
    throw error;
  }
  if (found === undefined) return undefined;
  const api = isCluster ? 'DescribeDBClusters' : 'DescribeDBInstances';
  if (found.identifier?.toLowerCase() !== identifier.toLowerCase()) {
    throw new Error(`${api} answered for another identifier`);
  }
  if (typeof found.resourceId !== 'string' || found.resourceId === '') {
    throw new Error(`${api} returned no resource id`);
  }
  return found.resourceId;
}

/** Not `unsettledInTransition`: a deploy over a moving database waits in the modify's own retry. */
export async function ownUpdateInTransition(
  this: RDSProvider,
  physicalId: string,
  resourceType: string,
  names: ReadonlySet<string>
): Promise<ReadonlySet<string>> {
  const settled = (status: string | undefined, pending: unknown): boolean =>
    isUnmovingDbStatus(status) && !holdsPendingValue(pending);
  if (resourceType === 'AWS::RDS::DBCluster') {
    const cluster = await this.describeDBCluster(physicalId);
    return settled(cluster?.Status, cluster?.PendingModifiedValues) ? new Set() : names;
  }
  if (resourceType === 'AWS::RDS::DBInstance') {
    const instance = await this.describeDBInstance(physicalId);
    return settled(instance?.DBInstanceStatus, instance?.PendingModifiedValues) ? new Set() : names;
  }
  return new Set();
}

export async function readCurrentStateDBInstance(
  this: RDSProvider,
  physicalId: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let inst;
  try {
    inst = await this.describeDBInstance(physicalId);
  } catch (err) {
    // Only the fault name proves the resource is gone; a looser message match means "cannot tell".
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
  if (inst.Engine !== undefined) result['Engine'] = inst.Engine;
  if (inst.DBClusterIdentifier !== undefined) {
    result['DBClusterIdentifier'] = inst.DBClusterIdentifier;
  }
  if (inst.DBSubnetGroup?.DBSubnetGroupName !== undefined) {
    result['DBSubnetGroupName'] = inst.DBSubnetGroup.DBSubnetGroupName;
  }
  if (inst.PubliclyAccessible !== undefined) {
    result['PubliclyAccessible'] = inst.PubliclyAccessible;
  }
  if (inst.AllocatedStorage !== undefined) {
    result['AllocatedStorage'] = inst.AllocatedStorage;
  }
  if (inst.MasterUsername !== undefined) result['MasterUsername'] = inst.MasterUsername;
  if (inst.DeletionProtection !== undefined) {
    result['DeletionProtection'] = inst.DeletionProtection;
  }
  if (inst.EngineVersion !== undefined) result['EngineVersion'] = inst.EngineVersion;
  if (inst.Endpoint?.Port !== undefined) result['Port'] = inst.Endpoint.Port;
  if (inst.StorageEncrypted !== undefined) {
    result['StorageEncrypted'] = inst.StorageEncrypted;
  }
  const sgIds = (inst.VpcSecurityGroups ?? [])
    .map((sg) => sg.VpcSecurityGroupId)
    .filter((id): id is string => !!id);
  if (sgIds.length > 0) result['VPCSecurityGroups'] = sgIds;
  if (inst.KmsKeyId !== undefined) result['KmsKeyId'] = inst.KmsKeyId;
  if (inst.MonitoringRoleArn !== undefined) {
    result['MonitoringRoleArn'] = inst.MonitoringRoleArn;
  }
  if (inst.MonitoringInterval !== undefined) {
    result['MonitoringInterval'] = inst.MonitoringInterval;
  }
  if (inst.IAMDatabaseAuthenticationEnabled !== undefined) {
    result['EnableIAMDatabaseAuthentication'] = inst.IAMDatabaseAuthenticationEnabled;
  }
  const managedSecret = dropsManagedPassword(properties, context)
    ? undefined
    : inst.MasterUserSecret;
  if (managedSecret?.KmsKeyId !== undefined) {
    result['MasterUserSecret'] = { KmsKeyId: managedSecret.KmsKeyId };
  }
  // RDS has a MasterUserSecret exactly while it manages the master password; there is no Describe
  // member for the flag.
  result['ManageMasterUserPassword'] = managedSecret !== undefined;
  const sameName = [
    'BackupRetentionPeriod',
    'PreferredBackupWindow',
    'PreferredMaintenanceWindow',
    'StorageType',
    'MultiAZ',
    'MaxAllocatedStorage',
    'AutoMinorVersionUpgrade',
    'CopyTagsToSnapshot',
    'PerformanceInsightsKMSKeyId',
    'PerformanceInsightsRetentionPeriod',
    'Iops',
    'StorageThroughput',
    'CACertificateIdentifier',
    'NetworkType',
    'LicenseModel',
    'PromotionTier',
    'DatabaseInsightsMode',
    'DedicatedLogVolume',
  ] as const;
  for (const key of sameName) {
    if (inst[key] !== undefined) result[key] = inst[key];
  }
  overlayOwnPendingValues(result, inst.PendingModifiedValues, properties, context);
  if (inst.PerformanceInsightsEnabled !== undefined) {
    result['EnablePerformanceInsights'] = inst.PerformanceInsightsEnabled;
  }
  // During an option group change the old membership is listed beside the new one, which is
  // pending-apply, then in-sync.
  const memberships = inst.OptionGroupMemberships ?? [];
  const optionGroupName = (
    memberships.find((m) => m.Status === 'in-sync' || m.Status === 'pending-apply') ??
    memberships[0]
  )?.OptionGroupName;
  if (optionGroupName !== undefined) result['OptionGroupName'] = optionGroupName;
  const parameterGroupName = inst.DBParameterGroups?.[0]?.DBParameterGroupName;
  if (parameterGroupName !== undefined) result['DBParameterGroupName'] = parameterGroupName;
  // Skipped for cluster members: DescribeDBInstances reports the cluster's log exports there.
  if (inst.DBClusterIdentifier === undefined) {
    const instanceLogs = liveLogExports(
      inst.EnabledCloudwatchLogsExports,
      inst.PendingModifiedValues?.PendingCloudwatchLogsExports
    );
    if (instanceLogs.length > 0) result['EnableCloudwatchLogsExports'] = instanceLogs;
  }
  const processorFeatures = liveProcessorFeatures(inst);
  if (processorFeatures !== undefined && processorFeatures.length > 0) {
    result['ProcessorFeatures'] = processorFeatures.map((feature) => ({
      Name: feature.Name,
      Value: feature.Value,
    }));
  }
  const volumes = readAdditionalStorageVolumes(inst);
  if (volumes !== undefined) result['AdditionalStorageVolumes'] = volumes;
  const replicationArn =
    inst.DBInstanceAutomatedBackupsReplications?.[0]?.DBInstanceAutomatedBackupsArn;
  const replicationRegion = replicationArn?.split(':')[3];
  if (replicationArn !== undefined && replicationRegion !== undefined && replicationRegion !== '') {
    result['AutomaticBackupReplicationRegion'] = replicationRegion;
    const backup = await replicatedBackup.call(this, replicationArn, context);
    if (backup.retention !== undefined) {
      result['AutomaticBackupReplicationRetentionPeriod'] = backup.retention;
    }
    if (backup.kmsKeyId !== undefined) {
      result['AutomaticBackupReplicationKmsKeyId'] = backup.kmsKeyId;
    }
  }
  // Zone only for single-AZ: a Multi-AZ instance changes zone on every failover.
  if (inst.DBName !== undefined) result['DBName'] = inst.DBName;
  if (inst.AvailabilityZone !== undefined && result['MultiAZ'] !== true) {
    result['AvailabilityZone'] = inst.AvailabilityZone;
  }
  for (const key of ['CharacterSetName', 'NcharCharacterSetName', 'Timezone'] as const) {
    if (inst[key] !== undefined) result[key] = inst[key];
  }
  if (inst.EngineLifecycleSupport !== undefined && inst.DBClusterIdentifier === undefined) {
    result['EngineLifecycleSupport'] = inst.EngineLifecycleSupport;
  }
  // RDS reports a same-region replica source as a bare identifier; templates name it by ARN.
  const liveSource = inst.ReadReplicaSourceDBInstanceIdentifier;
  if (liveSource !== undefined && liveSource !== '') {
    const ownArn = inst.DBInstanceArn;
    result['SourceDBInstanceIdentifier'] =
      liveSource.startsWith('arn:') || ownArn === undefined || !ownArn.startsWith('arn:')
        ? liveSource
        : `${ownArn.slice(0, ownArn.lastIndexOf(':') + 1)}${liveSource}`;
  }
  const liveClusterSource = inst.ReadReplicaSourceDBClusterIdentifier;
  if (
    liveClusterSource !== undefined &&
    liveClusterSource !== '' &&
    inst.DBClusterIdentifier === undefined
  ) {
    const ownArn = inst.DBInstanceArn;
    const prefix = ownArn?.startsWith('arn:') === true ? ownArn.split(':').slice(0, 5) : undefined;
    result['SourceDBClusterIdentifier'] =
      liveClusterSource.startsWith('arn:') || prefix === undefined || prefix.length < 5
        ? liveClusterSource
        : `${prefix.join(':')}:cluster:${liveClusterSource}`;
  }
  result['AssociatedRoles'] = associatedRolesReadback(inst.AssociatedRoles);
  if (inst.DBInstanceArn) await this.attachTags(result, inst.DBInstanceArn);
  return result;
}

export async function readCurrentStateDBCluster(
  this: RDSProvider,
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
  if (cluster.Engine !== undefined) result['Engine'] = cluster.Engine;
  if (cluster.EngineVersion !== undefined) result['EngineVersion'] = cluster.EngineVersion;
  if (cluster.MasterUsername !== undefined) result['MasterUsername'] = cluster.MasterUsername;
  if (cluster.DatabaseName !== undefined) result['DatabaseName'] = cluster.DatabaseName;
  if (cluster.Port !== undefined) result['Port'] = cluster.Port;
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
  if (cluster.DeletionProtection !== undefined) {
    result['DeletionProtection'] = cluster.DeletionProtection;
  }
  if (cluster.MonitoringRoleArn !== undefined) {
    result['MonitoringRoleArn'] = cluster.MonitoringRoleArn;
  }
  if (cluster.MonitoringInterval !== undefined) {
    result['MonitoringInterval'] = cluster.MonitoringInterval;
  }
  if (cluster.IAMDatabaseAuthenticationEnabled !== undefined) {
    result['EnableIAMDatabaseAuthentication'] = cluster.IAMDatabaseAuthenticationEnabled;
  }
  if (cluster.PubliclyAccessible !== undefined) {
    result['PubliclyAccessible'] = cluster.PubliclyAccessible;
  }
  const managedSecret = dropsManagedPassword(properties, context)
    ? undefined
    : cluster.MasterUserSecret;
  if (managedSecret?.KmsKeyId !== undefined) {
    result['MasterUserSecret'] = { KmsKeyId: managedSecret.KmsKeyId };
  }
  result['ManageMasterUserPassword'] = managedSecret !== undefined;
  // Emit only when AWS returns it: ModifyDBCluster rejects ServerlessV2ScalingConfiguration on
  // non-Serverless v2 clusters.
  if (
    cluster.ServerlessV2ScalingConfiguration?.MinCapacity !== undefined ||
    cluster.ServerlessV2ScalingConfiguration?.MaxCapacity !== undefined
  ) {
    const sc: Record<string, unknown> = {};
    if (cluster.ServerlessV2ScalingConfiguration?.MinCapacity !== undefined) {
      sc['MinCapacity'] = cluster.ServerlessV2ScalingConfiguration.MinCapacity;
    }
    if (cluster.ServerlessV2ScalingConfiguration?.MaxCapacity !== undefined) {
      sc['MaxCapacity'] = cluster.ServerlessV2ScalingConfiguration.MaxCapacity;
    }
    if (cluster.ServerlessV2ScalingConfiguration?.SecondsUntilAutoPause !== undefined) {
      sc['SecondsUntilAutoPause'] = cluster.ServerlessV2ScalingConfiguration.SecondsUntilAutoPause;
    }
    result['ServerlessV2ScalingConfiguration'] = sc;
  }
  if (cluster.DBClusterParameterGroup !== undefined) {
    result['DBClusterParameterGroupName'] = cluster.DBClusterParameterGroup;
  }
  if (cluster.PreferredBackupWindow !== undefined) {
    result['PreferredBackupWindow'] = cluster.PreferredBackupWindow;
  }
  if (cluster.PreferredMaintenanceWindow !== undefined) {
    result['PreferredMaintenanceWindow'] = cluster.PreferredMaintenanceWindow;
  }
  if (cluster.CopyTagsToSnapshot !== undefined) {
    result['CopyTagsToSnapshot'] = cluster.CopyTagsToSnapshot;
  }
  // Read the pending storage type first: it can stay in PendingModifiedValues after
  // ModifyDBCluster returns.
  const storageType =
    cluster.PendingModifiedValues?.StorageType ??
    cluster.StorageType ??
    (cluster.Engine?.toLowerCase().startsWith('aurora') ? 'aurora' : undefined);
  if (storageType !== undefined) result['StorageType'] = storageType;
  if (!cluster.Engine?.toLowerCase().startsWith('aurora')) {
    if (cluster.DBClusterInstanceClass !== undefined) {
      result['DBClusterInstanceClass'] = cluster.DBClusterInstanceClass;
    }
    const allocatedStorage =
      cluster.PendingModifiedValues?.AllocatedStorage ?? cluster.AllocatedStorage;
    if (allocatedStorage !== undefined) result['AllocatedStorage'] = allocatedStorage;
    const iops = cluster.PendingModifiedValues?.Iops ?? cluster.Iops;
    if (iops !== undefined) result['Iops'] = iops;
  }
  const clusterLogs = liveLogExports(
    cluster.EnabledCloudwatchLogsExports,
    cluster.PendingModifiedValues?.PendingCloudwatchLogsExports
  );
  if (clusterLogs.length > 0) result['EnableCloudwatchLogsExports'] = clusterLogs;
  if (cluster.AutoMinorVersionUpgrade !== undefined) {
    result['AutoMinorVersionUpgrade'] = cluster.AutoMinorVersionUpgrade;
  }
  if (cluster.NetworkType !== undefined) result['NetworkType'] = cluster.NetworkType;
  if (cluster.PerformanceInsightsEnabled !== undefined) {
    result['PerformanceInsightsEnabled'] = cluster.PerformanceInsightsEnabled;
  }
  if (cluster.PerformanceInsightsKMSKeyId !== undefined) {
    result['PerformanceInsightsKmsKeyId'] = cluster.PerformanceInsightsKMSKeyId;
  }
  if (cluster.PerformanceInsightsRetentionPeriod !== undefined) {
    result['PerformanceInsightsRetentionPeriod'] = cluster.PerformanceInsightsRetentionPeriod;
  }
  if (cluster.HttpEndpointEnabled !== undefined) {
    result['EnableHttpEndpoint'] = cluster.HttpEndpointEnabled;
  }
  if (cluster.DatabaseInsightsMode !== undefined) {
    result['DatabaseInsightsMode'] = cluster.DatabaseInsightsMode;
  }
  if (cluster.EngineLifecycleSupport !== undefined) {
    result['EngineLifecycleSupport'] = cluster.EngineLifecycleSupport;
  }
  // RDS omits ClusterScalabilityType on a cluster created with `standard`; drift reads absence as
  // `standard`.
  if (cluster.ClusterScalabilityType !== undefined) {
    result['ClusterScalabilityType'] = cluster.ClusterScalabilityType;
  }
  if (cluster.EngineMode !== undefined) result['EngineMode'] = cluster.EngineMode;
  if (cluster.AvailabilityZones !== undefined && cluster.AvailabilityZones.length > 0) {
    result['AvailabilityZones'] = [...cluster.AvailabilityZones];
  }
  if (cluster.GlobalClusterIdentifier !== undefined && cluster.GlobalClusterIdentifier !== '') {
    result['GlobalClusterIdentifier'] = cluster.GlobalClusterIdentifier;
  }
  if (
    cluster.ReplicationSourceIdentifier !== undefined &&
    cluster.ReplicationSourceIdentifier !== ''
  ) {
    result['ReplicationSourceIdentifier'] = cluster.ReplicationSourceIdentifier;
  }
  if (cluster.GlobalWriteForwardingRequested !== undefined) {
    result['EnableGlobalWriteForwarding'] = cluster.GlobalWriteForwardingRequested;
  }
  if (cluster.BacktrackWindow !== undefined) {
    result['BacktrackWindow'] = cluster.BacktrackWindow;
  }
  if (cluster.LocalWriteForwardingStatus !== undefined) {
    result['EnableLocalWriteForwarding'] =
      cluster.LocalWriteForwardingStatus === 'requested' ||
      cluster.LocalWriteForwardingStatus === 'enabled';
  }
  Object.assign(result, clusterNetworkingReadback(cluster));
  result['AssociatedRoles'] = associatedRolesReadback(cluster.AssociatedRoles);
  if (cluster.DBClusterArn) await this.attachTags(result, cluster.DBClusterArn);
  overlayOwnPendingValues(result, cluster.PendingModifiedValues, properties, context, [
    'BackupRetentionPeriod',
  ]);
  return result;
}

export async function importDBInstance(
  this: RDSProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'DBInstanceIdentifier');
  if (explicit) {
    try {
      const resp = await this.getClient().send(
        new DescribeDBInstancesCommand({ DBInstanceIdentifier: explicit })
      );
      // definedAttributes keeps an unassigned endpoint absent, so a still-creating instance
      // records nothing for it.
      const described = resp.DBInstances?.[0];
      const pendingAttributeKeys = pendingMovedAttributeKeys(described, input.properties ?? {});
      return {
        physicalId: explicit,
        attributes: dbInstanceAttributes(described, { settled: true }),
        ...(pendingAttributeKeys.length > 0 && { pendingAttributeKeys }),
      };
    } catch (err) {
      if ((err as { name?: string }).name === 'DBInstanceNotFoundFault') return null;
      throw err;
    }
  }
  return null;
}

export async function importDBCluster(
  this: RDSProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'DBClusterIdentifier');
  if (explicit) {
    try {
      const resp = await this.getClient().send(
        new DescribeDBClustersCommand({ DBClusterIdentifier: explicit })
      );
      const described = resp.DBClusters?.[0];
      return {
        physicalId: explicit,
        attributes: dbClusterAttributes(described),
      };
    } catch (err) {
      if ((err as { name?: string }).name === 'DBClusterNotFoundFault') return null;
      throw err;
    }
  }
  return null;
}
