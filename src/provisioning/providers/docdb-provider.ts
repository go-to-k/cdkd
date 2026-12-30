import { DocDBClient, type DBCluster } from '@aws-sdk/client-docdb';
import type { KMSClient } from '@aws-sdk/client-kms';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { type DeleteProgress } from '../delete-started.js';
import type { GlobalClusterDetachOptions } from '../recorded-identity-read.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { type DeleteContext } from '../region-check.js';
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
import {
  getClient,
  getCreateClient,
  create,
  refuseCreate,
  update,
  deleteImpl,
  wrapCaughtError,
  wrapDeleteError,
  isSameResource,
  resourceIdentity,
  recreatedCopyIdentity,
  readDbResourceIdIfExists,
  markChangedUnsettled,
  refuseBlock,
  readBooleanProperty,
  passwordBesideManaged,
  sleep,
} from './docdb/core.js';
import {
  createDBCluster,
  refuseUnencryptedRestoreSource,
  sendRestoreFollowUp,
  warnRestoredDifferences,
} from './docdb/cluster-create.js';
import {
  updateDBCluster,
  planGlobalClusterUpdate,
  liveGlobalClusterMatches,
  readClusterBlocks,
  planMasterCredentials,
} from './docdb/cluster-update.js';
import {
  deleteDBCluster,
  deleteDBClusterOnce,
  wrapGlobalClusterDetachError,
  detachFromGlobalCluster,
} from './docdb/cluster-delete.js';
import { createDBInstance, updateDBInstance, deleteDBInstance } from './docdb/instance.js';
import {
  waitForApplied,
  describeDBCluster,
  describeDBInstance,
  waitForMemberAfterClusterChange,
  requireClusterWhileWaiting,
  waitForClusterPortApplied,
  waitForSecurityGroupsApplied,
  deleteAfterProtectionFlip,
  waitForClusterAvailable,
  waitForClusterDeleted,
  waitForInstanceAvailable,
  waitForInstanceDeleted,
} from './docdb/wait.js';
import {
  getDriftUnknownPaths,
  getDriftUnorderedPaths,
  canonicalizeDriftPair,
  canonicalizeDriftProperties,
  canonicalizeUnsettledProperties,
  readUnsettled,
  unsettledInTransition,
  getDriftReadbackKeys,
  readCurrentState,
  readCurrentStateDBInstance,
  readCurrentStateDBCluster,
} from './docdb/read-state.js';
import { importImpl, importDBInstance, importDBCluster } from './docdb/import.js';
import { resolvesToKmsKey } from './docdb/cluster-drift.js';
import {
  DOCDB_CLUSTER_KEPT_ON_REMOVAL,
  DOCDB_CLUSTER_UNMEASURED_ON_REMOVAL,
  DOCDB_INSTANCE_KEPT_ON_REMOVAL,
  type GlobalClusterUpdate,
  GlobalClusterDetachError,
  type DocDBClusterRestore,
  type DocDBRestoreFollowUp,
} from './docdb/shared.js';
export { DOCDB_CLUSTER_KEPT_ON_REMOVAL } from './docdb/shared.js';

export class DocDBProvider implements ResourceProvider {
  docdbClient?: DocDBClient;
  createClient?: DocDBClient;
  kmsClient?: KMSClient;
  readonly providerRegion: string | undefined;
  logger: ConsoleLogger = getLogger().child('DocDBProvider');

  /**
   * `region` pins the client: the Cloud Control final-snapshot delete hand-off passes its own
   * vetted region.
   */
  constructor(options?: { region?: string }) {
    this.providerRegion = options?.region ?? ambientRegion();
  }
  readonly protectionFlips = new ProtectionFlipRegistry();

  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::DocDB::DBCluster',
      new Set([
        'AvailabilityZones',
        'DBClusterIdentifier',
        'DBSubnetGroupName',
        'KmsKeyId',
        'MasterUsername',
        'StorageEncrypted',
        'Port',
        'Tags',
        'MasterUserPassword',
        'RotateMasterUserPassword',
        'GlobalClusterIdentifier',
        'SnapshotIdentifier',
        'SourceDBClusterIdentifier',
        'RestoreToTime',
        'RestoreType',
        'UseLatestRestorableTime',
        ...DOCDB_CLUSTER_KEPT_ON_REMOVAL,
        ...DOCDB_CLUSTER_UNMEASURED_ON_REMOVAL,
      ]),
    ],
    [
      'AWS::DocDB::DBInstance',
      new Set([
        'DBInstanceIdentifier',
        'DBClusterIdentifier',
        'AvailabilityZone',
        'DBInstanceClass',
        'Tags',
        'AutoMinorVersionUpgrade',
        'CertificateRotationRestart',
        ...DOCDB_INSTANCE_KEPT_ON_REMOVAL,
      ]),
    ],
  ]);

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::DocDB::DBCluster',
      new Set([
        'DBClusterIdentifier',
        'EngineVersion',
        'MasterUsername',
        'MasterUserPassword',
        'Port',
        'VpcSecurityGroupIds',
        'DBSubnetGroupName',
        'StorageEncrypted',
        'KmsKeyId',
        'BackupRetentionPeriod',
        'PreferredBackupWindow',
        'PreferredMaintenanceWindow',
        'DBClusterParameterGroupName',
        'DeletionProtection',
        'Tags',
        'AvailabilityZones',
        'CopyTagsToSnapshot',
        'EnableCloudwatchLogsExports',
        'GlobalClusterIdentifier',
        'ManageMasterUserPassword',
        'MasterUserSecretKmsKeyId',
        'NetworkType',
        'RotateMasterUserPassword',
        'ServerlessV2ScalingConfiguration',
        'StorageType',
        'RestoreToTime',
        'RestoreType',
        'SnapshotIdentifier',
        'SourceDBClusterIdentifier',
        'UseLatestRestorableTime',
      ]),
    ],
    [
      'AWS::DocDB::DBInstance',
      new Set([
        'DBInstanceIdentifier',
        'DBInstanceClass',
        'DBClusterIdentifier',
        'AvailabilityZone',
        'PreferredMaintenanceWindow',
        'AutoMinorVersionUpgrade',
        'Tags',
        'CACertificateIdentifier',
        'CertificateRotationRestart',
        'EnablePerformanceInsights',
      ]),
    ],
  ]);

  getClient(): DocDBClient {
    return getClient.call(this);
  }

  getCreateClient(): DocDBClient {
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
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, properties, context);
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

  createDBCluster(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    mask: ((text: string) => string) | undefined,
    replayingState: boolean
  ): Promise<ResourceCreateResult> {
    return createDBCluster.call(this, logicalId, resourceType, properties, mask, replayingState);
  }

  refuseUnencryptedRestoreSource(
    properties: Record<string, unknown>,
    restore: DocDBClusterRestore,
    resourceType: string,
    logicalId: string,
    mask: ((text: string) => string) | undefined
  ): Promise<void> {
    return refuseUnencryptedRestoreSource.call(
      this,
      properties,
      restore,
      resourceType,
      logicalId,
      mask
    );
  }

  sendRestoreFollowUp(
    logicalId: string,
    resourceType: string,
    physicalId: string,
    followUp: DocDBRestoreFollowUp,
    mask: ((text: string) => string) | undefined
  ): Promise<void> {
    return sendRestoreFollowUp.call(this, logicalId, resourceType, physicalId, followUp, mask);
  }

  warnRestoredDifferences(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    restore: DocDBClusterRestore,
    cluster: DBCluster
  ): void {
    return warnRestoredDifferences.call(
      this,
      logicalId,
      resourceType,
      properties,
      restore,
      cluster
    );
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
    properties: Record<string, unknown> | undefined,
    context?: DeleteContext
  ): Promise<void> {
    return deleteDBCluster.call(this, logicalId, physicalId, resourceType, properties, context);
  }

  deleteDBClusterOnce(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown> | undefined,
    context: DeleteContext | undefined,
    flip: ProtectionFlipRecord
  ): Promise<void> {
    return deleteDBClusterOnce.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      context,
      flip
    );
  }

  wrapGlobalClusterDetachError(
    error: unknown,
    mask: (text: string) => string,
    build: (text: string) => string
  ): GlobalClusterDetachError {
    return wrapGlobalClusterDetachError.call(this, error, mask, build);
  }

  detachFromGlobalCluster(
    logicalId: string,
    physicalId: string,
    globalClusterId: string,
    options: GlobalClusterDetachOptions,
    progress: DeleteProgress,
    mask: (text: string) => string
  ): Promise<boolean> {
    return detachFromGlobalCluster.call(
      this,
      logicalId,
      physicalId,
      globalClusterId,
      options,
      progress,
      mask
    );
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

  markChangedUnsettled(
    keys: readonly string[],
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context: UpdateContext | undefined
  ): void {
    return markChangedUnsettled.call(this, keys, properties, previousProperties, context);
  }

  refuseBlock(
    logicalId: string,
    resourceType: string,
    physicalId: string | undefined,
    text: string
  ): never {
    return refuseBlock.call(this, logicalId, resourceType, physicalId, text);
  }

  planGlobalClusterUpdate(
    physicalId: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    resourceType: string,
    logicalId: string,
    origin: { stateBorne: boolean; physicalId?: string },
    fromReadback: boolean
  ): Promise<GlobalClusterUpdate> {
    return planGlobalClusterUpdate.call(
      this,
      physicalId,
      properties,
      previousProperties,
      resourceType,
      logicalId,
      origin,
      fromReadback
    );
  }

  liveGlobalClusterMatches(
    physicalId: string,
    desiredId: string | undefined
  ): Promise<boolean | undefined> {
    return liveGlobalClusterMatches.call(this, physicalId, desiredId);
  }

  readClusterBlocks(
    properties: Record<string, unknown>,
    resourceType: string,
    logicalId: string,
    origin: { stateBorne: boolean; physicalId?: string },
    creating: boolean
  ): {
    logTypes: string[] | undefined;
    scaling: { MinCapacity: number; MaxCapacity: number } | null | undefined;
  } {
    return readClusterBlocks.call(this, properties, resourceType, logicalId, origin, creating);
  }

  planMasterCredentials(
    physicalId: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    resourceType: string,
    logicalId: string,
    context: UpdateContext | undefined,
    origin: { stateBorne: boolean; physicalId?: string }
  ): Promise<{
    managed: boolean | undefined;
    secretKmsKey: string | undefined;
    password: string | undefined;
    heldWarning: string | undefined;
    effectiveProperties?: Record<string, unknown>;
  }> {
    return planMasterCredentials.call(
      this,
      physicalId,
      properties,
      previousProperties,
      resourceType,
      logicalId,
      context,
      origin
    );
  }

  readBooleanProperty(
    key: 'ManageMasterUserPassword' | 'EnablePerformanceInsights',
    properties: Record<string, unknown>,
    resourceType: string,
    logicalId: string,
    origin: { stateBorne: boolean; physicalId?: string }
  ): boolean | undefined {
    return readBooleanProperty.call(this, key, properties, resourceType, logicalId, origin);
  }

  passwordBesideManaged(
    managed: boolean | undefined,
    removedFromManaged: boolean,
    password: string | undefined,
    resourceType: string,
    logicalId: string,
    origin: { stateBorne: boolean; physicalId?: string }
  ): string | undefined {
    return passwordBesideManaged.call(
      this,
      managed,
      removedFromManaged,
      password,
      resourceType,
      logicalId,
      origin
    );
  }

  waitForApplied<T>(
    logicalId: string,
    applied: ReadonlyMap<string, (live: T | undefined) => boolean>,
    read: () => Promise<T | undefined>,
    maxWaitMs?: number
  ): Promise<void> {
    return (waitForApplied<T>).call(this, logicalId, applied, read, maxWaitMs);
  }

  describeDBCluster(dbClusterIdentifier: string) {
    return describeDBCluster.call(this, dbClusterIdentifier);
  }

  describeDBInstance(dbInstanceIdentifier: string) {
    return describeDBInstance.call(this, dbInstanceIdentifier);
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
    resourceType: 'AWS::DocDB::DBCluster' | 'AWS::DocDB::DBInstance',
    identifier: string
  ): Promise<string | undefined> {
    return readDbResourceIdIfExists.call(this, resourceType, identifier);
  }

  waitForMemberAfterClusterChange(
    dbInstanceIdentifier: string,
    clusterLogicalId: string,
    transitional: ReadonlySet<string>,
    change: string,
    maxWaitMs?: number
  ): Promise<void> {
    return waitForMemberAfterClusterChange.call(
      this,
      dbInstanceIdentifier,
      clusterLogicalId,
      transitional,
      change,
      maxWaitMs
    );
  }

  requireClusterWhileWaiting(
    cluster: DBCluster | undefined,
    logicalId: string,
    change: string
  ): DBCluster {
    return requireClusterWhileWaiting.call(this, cluster, logicalId, change);
  }

  waitForClusterPortApplied(
    dbClusterIdentifier: string,
    logicalId: string,
    port: number,
    maxWaitMs?: number
  ): Promise<void> {
    return waitForClusterPortApplied.call(this, dbClusterIdentifier, logicalId, port, maxWaitMs);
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
    maxWaitMs?: number,
    signal?: AbortSignal
  ): Promise<void> {
    return waitForClusterAvailable.call(this, logicalId, dbClusterIdentifier, maxWaitMs, signal);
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
    aws: Record<string, unknown>,
    properties?: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    return canonicalizeDriftPair.call(this, resourceType, baseline, aws, properties);
  }

  resolvesToKmsKey(key: string, liveKey: string): Promise<boolean> {
    return resolvesToKmsKey.call(this, key, liveKey);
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

  getDriftReadbackKeys(resourceType: string): string[] {
    return getDriftReadbackKeys.call(this, resourceType);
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

  importDBInstance(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importDBInstance.call(this, input);
  }

  importDBCluster(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importDBCluster.call(this, input);
  }
}
