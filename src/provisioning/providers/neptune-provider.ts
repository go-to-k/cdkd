import { NeptuneClient, type DBCluster } from '@aws-sdk/client-neptune';
import { EC2Client } from '@aws-sdk/client-ec2';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import type { DeleteContext } from '../region-check.js';
import type {
  ResourceProvider,
  CreateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  ResourceImportInput,
  ResourceImportResult,
  ResourceIdentityVerdict,
  ReadCurrentStateContext,
  ResourceNotFound,
} from '../../types/resource.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import {
  ProtectionFlipRegistry,
  type ProtectionFlipRecord,
} from './deletion-protection-compensation.js';
import type { AssociatedRole } from './db-associated-roles.js';
import {
  getClient,
  getEc2Client,
  getCreateClient,
  create,
  refuseCreate,
  update,
  deleteImpl,
  wrapCaughtError,
  wrapDeleteError,
  applyTagDiff,
  isNotFoundError,
  isSameResource,
  resourceIdentity,
  recreatedCopyIdentity,
  readDbResourceIdIfExists,
} from './neptune/core.js';
import {
  createDBSubnetGroup,
  updateDBSubnetGroup,
  deleteDBSubnetGroup,
} from './neptune/subnet-group.js';
import {
  createDBCluster,
  sendRestoreFollowUp,
  warnIgnoredRestoreProperties,
} from './neptune/cluster-create.js';
import {
  updateDBCluster,
  readClusterBlocks,
  applyClusterRoles,
  waitForClusterRolesSettled,
  warnKeptRemovals,
  readPublicAccess,
  warnPublicAccessKept,
  dbClusterSecurityGroupsToSend,
} from './neptune/cluster-update.js';
import {
  deleteDBCluster,
  deleteDBClusterOnce,
  deleteAfterProtectionFlip,
} from './neptune/cluster-delete.js';
import {
  createDBInstance,
  updateDBInstance,
  deleteDBInstance,
  deleteDBInstanceOnce,
} from './neptune/instance.js';
import {
  waitForApplied,
  pollUntilSettled,
  describeDBCluster,
  describeDBInstance,
  waitForMemberAfterSecurityGroupChange,
  requireClusterWhileWaiting,
  waitForSecurityGroupsApplied,
  waitForClusterAvailable,
  waitForClusterDeleted,
  waitForInstanceAvailable,
  waitForInstanceDeleted,
  sleep,
} from './neptune/waits.js';
import {
  getDriftUnknownPaths,
  getDriftUnorderedPaths,
  canonicalizeDriftPair,
  canonicalizeDriftProperties,
  canonicalizeUnsettledProperties,
  readUnsettled,
  unsettledInTransition,
  readCurrentState,
  readCurrentStateDBInstance,
  readCurrentStateDBCluster,
  readCurrentStateDBSubnetGroup,
  attachTags,
} from './neptune/read-state.js';
import {
  importImpl,
  importDBInstance,
  importDBCluster,
  importDBSubnetGroup,
} from './neptune/import.js';
import {
  CLUSTER_KEPT_ON_REMOVAL,
  CLUSTER_UNMEASURED_ON_REMOVAL,
  type ClusterRestore,
  INSTANCE_KEPT_ON_REMOVAL,
  type RestoreFollowUp,
} from './neptune/shared.js';

const DB_CLUSTER_KEYS: readonly string[] = [
  'AssociatedRoles',
  'BackupRetentionPeriod',
  'CopyTagsToSnapshot',
  'DBClusterIdentifier',
  'DBClusterParameterGroupName',
  'DBPort',
  'DBSubnetGroupName',
  'DeletionProtection',
  'EnableCloudwatchLogsExports',
  'EngineVersion',
  'IamAuthEnabled',
  'KmsKeyId',
  'NetworkType',
  'PreferredBackupWindow',
  'PreferredMaintenanceWindow',
  'ServerlessScalingConfiguration',
  'StorageEncrypted',
  'Tags',
  'VpcSecurityGroupIds',
];

const DB_INSTANCE_KEYS: readonly string[] = [
  'AutoMinorVersionUpgrade',
  'AvailabilityZone',
  'DBClusterIdentifier',
  'DBInstanceClass',
  'DBInstanceIdentifier',
  'DBParameterGroupName',
  'DBSubnetGroupName',
  'PreferredMaintenanceWindow',
  'PubliclyAccessible',
  'Tags',
];

const DB_SUBNET_GROUP_KEYS: readonly string[] = [
  'DBSubnetGroupDescription',
  'DBSubnetGroupName',
  'SubnetIds',
  'Tags',
];

export class NeptuneProvider implements ResourceProvider {
  neptuneClient?: NeptuneClient;
  createClient?: NeptuneClient;
  ec2Client?: EC2Client;
  readonly providerRegion: string | undefined;
  logger: ConsoleLogger = getLogger().child('NeptuneProvider');
  readonly protectionFlips = new ProtectionFlipRegistry();

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Neptune::DBSubnetGroup',
      new Set(['DBSubnetGroupName', 'DBSubnetGroupDescription', 'SubnetIds', 'Tags']),
    ],
    [
      'AWS::Neptune::DBCluster',
      new Set([
        'DBClusterIdentifier',
        'EngineVersion',
        'DBPort',
        'Port',
        'VpcSecurityGroupIds',
        'DBSubnetGroupName',
        'StorageEncrypted',
        'KmsKeyId',
        'BackupRetentionPeriod',
        'PreferredBackupWindow',
        'PreferredMaintenanceWindow',
        'DBClusterParameterGroupName',
        'IamAuthEnabled',
        'DeletionProtection',
        'Tags',
        'AssociatedRoles',
        'AvailabilityZones',
        'CopyTagsToSnapshot',
        'DBInstanceParameterGroupName',
        'EnableCloudwatchLogsExports',
        'NetworkType',
        'ServerlessScalingConfiguration',
        'RestoreToTime',
        'RestoreType',
        'SnapshotIdentifier',
        'SourceDBClusterIdentifier',
        'UseLatestRestorableTime',
      ]),
    ],
    [
      'AWS::Neptune::DBInstance',
      new Set([
        'DBInstanceIdentifier',
        'DBInstanceClass',
        'DBClusterIdentifier',
        'DBSubnetGroupName',
        'DBParameterGroupName',
        'AvailabilityZone',
        'PreferredMaintenanceWindow',
        'AutoMinorVersionUpgrade',
        'DeletionProtection',
        'Tags',
        'AllowMajorVersionUpgrade',
        'PubliclyAccessible',
      ]),
    ],
  ]);

  unhandledByDesign = new Map<string, ReadonlyMap<string, string>>([
    [
      'AWS::Neptune::DBCluster',
      new Map([
        [
          'GlobalClusterIdentifier',
          'Cloud Control owns a global-cluster member: NeptuneProvider has no detach, and a member cannot be deleted while attached (deletesThroughSdkProvider keeps its delete there too)',
        ],
      ]),
    ],
    [
      'AWS::Neptune::DBInstance',
      new Map([
        [
          'DBSnapshotIdentifier',
          'The CloudFormation schema documents it as not supported, and CreateDBInstance has no such member: a Neptune instance is not restored from a snapshot, its cluster is',
        ],
      ]),
    ],
  ]);

  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Neptune::DBCluster',
      new Set([
        'DBClusterIdentifier',
        'DBSubnetGroupName',
        'StorageEncrypted',
        'KmsKeyId',
        'AvailabilityZones',
        'VpcSecurityGroupIds',
        'Tags',
        'AssociatedRoles',
        'EnableCloudwatchLogsExports',
        'DBInstanceParameterGroupName',
        'RestoreToTime',
        'RestoreType',
        'SnapshotIdentifier',
        'SourceDBClusterIdentifier',
        'UseLatestRestorableTime',
        ...CLUSTER_KEPT_ON_REMOVAL,
        ...CLUSTER_UNMEASURED_ON_REMOVAL,
      ]),
    ],
    [
      'AWS::Neptune::DBInstance',
      new Set([
        'DBInstanceIdentifier',
        'DBClusterIdentifier',
        'DBSubnetGroupName',
        'AvailabilityZone',
        'DBInstanceClass',
        'DeletionProtection',
        'Tags',
        'AllowMajorVersionUpgrade',
        'PubliclyAccessible',
        ...INSTANCE_KEPT_ON_REMOVAL,
      ]),
    ],
  ]);

  constructor(options?: { region?: string }) {
    this.providerRegion = options?.region ?? ambientRegion();
  }

  getClient(): NeptuneClient {
    return getClient.call(this);
  }

  getEc2Client(): EC2Client {
    return getEc2Client.call(this);
  }

  getCreateClient(): NeptuneClient {
    return getCreateClient.call(this);
  }

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return create.call(this, logicalId, resourceType, properties, context);
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    return refuseCreate.call(this, logicalId, resourceType, properties, context);
  }

  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return update.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, _properties, context);
  }

  createDBSubnetGroup(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    mask: ((text: string) => string) | undefined
  ): Promise<ResourceCreateResult> {
    return createDBSubnetGroup.call(this, logicalId, resourceType, properties, mask);
  }

  updateDBSubnetGroup(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    mask: ((text: string) => string) | undefined
  ): Promise<ResourceUpdateResult> {
    return updateDBSubnetGroup.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      mask
    );
  }

  deleteDBSubnetGroup(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context?: DeleteContext
  ): Promise<void> {
    return deleteDBSubnetGroup.call(this, logicalId, physicalId, resourceType, context);
  }

  createDBCluster(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    mask: ((text: string) => string) | undefined,
    replayingState: boolean
  ): Promise<ResourceCreateResult> {
    return createDBCluster.call(this, logicalId, resourceType, properties, mask, replayingState);
  }

  sendRestoreFollowUp(
    logicalId: string,
    resourceType: string,
    physicalId: string,
    followUp: RestoreFollowUp,
    mask: ((text: string) => string) | undefined
  ): Promise<void> {
    return sendRestoreFollowUp.call(this, logicalId, resourceType, physicalId, followUp, mask);
  }

  warnIgnoredRestoreProperties(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    restore: ClusterRestore | undefined
  ): void {
    return warnIgnoredRestoreProperties.call(this, logicalId, resourceType, properties, restore);
  }

  updateDBCluster(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return updateDBCluster.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  deleteDBCluster(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context?: DeleteContext
  ): Promise<void> {
    return deleteDBCluster.call(this, logicalId, physicalId, resourceType, context);
  }

  deleteDBClusterOnce(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context: DeleteContext | undefined,
    flip: ProtectionFlipRecord
  ): Promise<void> {
    return deleteDBClusterOnce.call(this, logicalId, physicalId, resourceType, context, flip);
  }

  createDBInstance(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    mask: ((text: string) => string) | undefined,
    replayingState: boolean
  ): Promise<ResourceCreateResult> {
    return createDBInstance.call(this, logicalId, resourceType, properties, mask, replayingState);
  }

  updateDBInstance(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context: UpdateContext | undefined
  ): Promise<ResourceUpdateResult> {
    return updateDBInstance.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  deleteDBInstance(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context?: DeleteContext
  ): Promise<void> {
    return deleteDBInstance.call(this, logicalId, physicalId, resourceType, context);
  }

  deleteDBInstanceOnce(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context: DeleteContext | undefined,
    flip: ProtectionFlipRecord
  ): Promise<void> {
    return deleteDBInstanceOnce.call(this, logicalId, physicalId, resourceType, context, flip);
  }

  wrapCaughtError(
    mask: ((text: string) => string) | undefined,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    return wrapCaughtError.call(this, mask, error, build);
  }

  wrapDeleteError(
    mask: ((text: string) => string) | undefined,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    return wrapDeleteError.call(this, mask, error, build);
  }

  applyTagDiff(
    arn: string,
    resourceType: string,
    logicalId: string,
    oldTagsRaw: unknown,
    newTagsRaw: unknown
  ): Promise<void> {
    return applyTagDiff.call(this, arn, resourceType, logicalId, oldTagsRaw, newTagsRaw);
  }

  isNotFoundError(error: unknown, faultName: string): boolean {
    return isNotFoundError.call(this, error, faultName);
  }

  isSameResource(
    journaledPhysicalId: string,
    record: { physicalId: string },
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<ResourceIdentityVerdict> {
    return isSameResource.call(this, journaledPhysicalId, record, resourceType, context);
  }

  resourceIdentity(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<string | ResourceNotFound | undefined> {
    return resourceIdentity.call(this, physicalId, resourceType, context);
  }

  recreatedCopyIdentity(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<string | ResourceNotFound | undefined> {
    return recreatedCopyIdentity.call(this, physicalId, resourceType, context);
  }

  readDbResourceIdIfExists(
    resourceType: 'AWS::Neptune::DBCluster' | 'AWS::Neptune::DBInstance',
    identifier: string
  ): Promise<string | undefined> {
    return readDbResourceIdIfExists.call(this, resourceType, identifier);
  }

  readClusterBlocks(
    properties: Record<string, unknown>,
    resourceType: string,
    logicalId: string,
    origin: { creating: boolean; stateBorne: boolean; physicalId?: string }
  ): {
    roles: AssociatedRole[];
    logTypes: string[];
    scaling: { MinCapacity: number; MaxCapacity: number } | null | undefined;
  } {
    return readClusterBlocks.call(this, properties, resourceType, logicalId, origin);
  }

  applyClusterRoles(
    logicalId: string,
    physicalId: string,
    desired: readonly AssociatedRole[],
    previous: readonly AssociatedRole[],
    mask: ((text: string) => string) | undefined,
    marks: Pick<UpdateContext, 'markUnsettled' | 'markAttempted'> | undefined
  ): Promise<void> {
    return applyClusterRoles.call(this, logicalId, physicalId, desired, previous, mask, marks);
  }

  waitForClusterRolesSettled(
    logicalId: string,
    physicalId: string,
    attached: ReadonlySet<string>,
    detached: ReadonlySet<string>,
    mask: ((text: string) => string) | undefined
  ): Promise<void> {
    return waitForClusterRolesSettled.call(this, logicalId, physicalId, attached, detached, mask);
  }

  waitForApplied(
    logicalId: string,
    what: string,
    applied: () => Promise<boolean>,
    maxWaitMs?: number
  ): Promise<void> {
    return waitForApplied.call(this, logicalId, what, applied, maxWaitMs);
  }

  pollUntilSettled(settled: () => Promise<boolean>, maxWaitMs?: number): Promise<boolean> {
    return pollUntilSettled.call(this, settled, maxWaitMs);
  }

  describeDBCluster(dbClusterIdentifier: string) {
    return describeDBCluster.call(this, dbClusterIdentifier);
  }

  warnKeptRemovals(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    kept: readonly string[],
    context: UpdateContext | undefined,
    measured = true
  ): void {
    return warnKeptRemovals.call(
      this,
      logicalId,
      resourceType,
      properties,
      previousProperties,
      kept,
      context,
      measured
    );
  }

  readPublicAccess(
    properties: Record<string, unknown>,
    resourceType: string,
    logicalId: string,
    physicalId: string | undefined,
    stateBorne: boolean
  ): boolean | undefined {
    return readPublicAccess.call(this, properties, resourceType, logicalId, physicalId, stateBorne);
  }

  warnPublicAccessKept(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context: UpdateContext | undefined
  ): void {
    return warnPublicAccessKept.call(
      this,
      logicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  dbClusterSecurityGroupsToSend(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context: UpdateContext | undefined
  ): Promise<string[] | undefined> {
    return dbClusterSecurityGroupsToSend.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  describeDBInstance(dbInstanceIdentifier: string) {
    return describeDBInstance.call(this, dbInstanceIdentifier);
  }

  waitForMemberAfterSecurityGroupChange(
    dbInstanceIdentifier: string,
    clusterLogicalId: string,
    maxWaitMs?: number
  ): Promise<void> {
    return waitForMemberAfterSecurityGroupChange.call(
      this,
      dbInstanceIdentifier,
      clusterLogicalId,
      maxWaitMs
    );
  }

  requireClusterWhileWaiting(cluster: DBCluster | undefined, logicalId: string): DBCluster {
    return requireClusterWhileWaiting.call(this, cluster, logicalId);
  }

  waitForSecurityGroupsApplied(
    dbClusterIdentifier: string,
    logicalId: string,
    expected: readonly string[],
    maxWaitMs?: number
  ): Promise<void> {
    return waitForSecurityGroupsApplied.call(
      this,
      dbClusterIdentifier,
      logicalId,
      expected,
      maxWaitMs
    );
  }

  deleteAfterProtectionFlip(
    logicalId: string,
    physicalId: string,
    send: () => Promise<unknown>
  ): Promise<void> {
    return deleteAfterProtectionFlip.call(this, logicalId, physicalId, send);
  }

  waitForClusterAvailable(
    logicalId: string,
    dbClusterIdentifier: string,
    during = 'being created',
    maxWaitMs?: number,
    signal?: AbortSignal
  ): Promise<void> {
    return waitForClusterAvailable.call(
      this,
      logicalId,
      dbClusterIdentifier,
      during,
      maxWaitMs,
      signal
    );
  }

  waitForClusterDeleted(
    logicalId: string,
    dbClusterIdentifier: string,
    maxWaitMs?: number
  ): Promise<void> {
    return waitForClusterDeleted.call(this, logicalId, dbClusterIdentifier, maxWaitMs);
  }

  waitForInstanceAvailable(
    logicalId: string,
    dbInstanceIdentifier: string,
    maxWaitMs?: number,
    signal?: AbortSignal
  ): Promise<void> {
    return waitForInstanceAvailable.call(this, logicalId, dbInstanceIdentifier, maxWaitMs, signal);
  }

  waitForInstanceDeleted(dbInstanceIdentifier: string, maxWaitMs?: number): Promise<void> {
    return waitForInstanceDeleted.call(this, dbInstanceIdentifier, maxWaitMs);
  }

  sleep(ms: number): Promise<void> {
    return sleep.call(this, ms);
  }

  getDriftUnknownPaths(resourceType: string, properties?: Record<string, unknown>): string[] {
    return getDriftUnknownPaths.call(this, resourceType, properties);
  }

  canonicalizeDriftPair(
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    return canonicalizeDriftPair.call(this, resourceType, baseline, aws);
  }

  getDriftUnorderedPaths(resourceType: string): string[] {
    return getDriftUnorderedPaths.call(this, resourceType);
  }

  canonicalizeDriftProperties(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return canonicalizeDriftProperties.call(this, resourceType, properties);
  }

  canonicalizeUnsettledProperties(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return canonicalizeUnsettledProperties.call(this, resourceType, properties);
  }

  readUnsettled(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    names: ReadonlySet<string>,
    recordedProperties?: Record<string, unknown>,
    desiredProperties?: Record<string, unknown>,
    attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readUnsettled.call(
      this,
      physicalId,
      logicalId,
      resourceType,
      names,
      recordedProperties,
      desiredProperties,
      attemptedItems
    );
  }

  unsettledInTransition(
    physicalId: string,
    _logicalId: string,
    resourceType: string,
    names: ReadonlySet<string>,
    _recordedProperties?: Record<string, unknown>,
    desiredProperties?: Record<string, unknown>
  ): Promise<ReadonlySet<string>> {
    return unsettledInTransition.call(
      this,
      physicalId,
      _logicalId,
      resourceType,
      names,
      _recordedProperties,
      desiredProperties
    );
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  readCurrentState(
    physicalId: string,
    _logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, _logicalId, resourceType, properties, context);
  }

  getDriftReadbackKeys(resourceType: string): readonly string[] {
    switch (resourceType) {
      case 'AWS::Neptune::DBCluster':
        return DB_CLUSTER_KEYS;
      case 'AWS::Neptune::DBInstance':
        return DB_INSTANCE_KEYS;
      case 'AWS::Neptune::DBSubnetGroup':
        return DB_SUBNET_GROUP_KEYS;
      default:
        return [];
    }
  }

  readCurrentStateDBInstance(
    physicalId: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentStateDBInstance.call(this, physicalId, properties, context);
  }

  readCurrentStateDBCluster(
    physicalId: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentStateDBCluster.call(this, physicalId, properties, context);
  }

  readCurrentStateDBSubnetGroup(
    physicalId: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentStateDBSubnetGroup.call(this, physicalId);
  }

  attachTags(result: Record<string, unknown>, arn: string): Promise<void> {
    return attachTags.call(this, result, arn);
  }

  importDBInstance(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importDBInstance.call(this, input);
  }

  importDBCluster(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importDBCluster.call(this, input);
  }

  importDBSubnetGroup(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importDBSubnetGroup.call(this, input);
  }
}
