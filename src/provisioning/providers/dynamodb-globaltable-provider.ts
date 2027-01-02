import type { SharedLookups } from '../shared-lookup.js';
import type { Logger } from '../../types/config.js';
import { KMSClient } from '@aws-sdk/client-kms';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { ApplicationAutoScalingClient } from '@aws-sdk/client-application-auto-scaling';
import { getLogger } from '../../utils/logger.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import type { DeleteContext } from '../region-check.js';
import { ProtectionFlipRegistry } from './dynamodb-delete-budget.js';
import { ElapsedBudgetRegistry } from '../../utils/elapsed-budget.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  CreateContext,
  RefuseCreateAfterReadsContext,
  UpdateContext,
} from '../../types/resource.js';
import { clientDefaultsFor, type CredentialConfig } from '../../utils/ambient-client-defaults.js';
import {
  getCreateClient,
  getMinResourceTimeoutMs,
  getRegionalClient,
  getRegionalAutoScalingClient,
  getLocalAutoScalingClient,
  replicaArnForRegion,
  operationSinks,
  wrapMaskedError,
  cleanupFailureText,
  wrapDeleteError,
  autoScalingClientForRegion,
  kmsClientFor,
  kmsKeyManager,
} from './dynamodb-globaltable/clients.js';
import { create, refuseCreateAfterReads } from './dynamodb-globaltable/create.js';
import { createPreflight } from './dynamodb-globaltable/create-preflight.js';
import {
  rollBackCreatedTable,
  reportThroughputDiagnostics,
  warmThroughputForSend,
  tableWarmThroughputForSend,
  applyVectorIndexUpdates,
  waitForVectorIndexesSettled,
} from './dynamodb-globaltable/create-support.js';
import {
  addReplica,
  setReplicaDeletionProtection,
  sendReplicaDeletionProtection,
  writeReplicaDeletionProtection,
  waitForReplicaProtectionSettled,
  convergeReplicaDeletionProtection,
  convergeReplicaDisassociationProtection,
  setReplicaDisassociationProtection,
  convergeReplicaSettings,
} from './dynamodb-globaltable/replica-protection.js';
import {
  applyReplicaKeys,
  readLiveKeys,
  replicaKeysRequest,
  applyReplicaSettings,
  sendReplicationMode,
  applyReplicaIndexInsights,
  readLiveReplicaSettings,
} from './dynamodb-globaltable/replica-settings.js';
import {
  deleteOldStreamPolicy,
  kinesisStreaming,
  waitForKinesisDisableSettled,
  activeKinesisStreamArns,
  sendReplicaSettingOp,
  retrySettlingRefusal,
  sendLocalSettingUpdate,
  waitForGlobalTableSettled,
  dropReplicaForDelete,
  restoreReplicaDeletionProtection,
  waitForRegionalCopyReleased,
} from './dynamodb-globaltable/replica-ops.js';
import {
  dropReplicasForDelete,
  dropAllReplicasAtOnce,
} from './dynamodb-globaltable/delete-replicas.js';
import { protectedRegionsBeforeDelete } from './dynamodb-globaltable/protection-preflight.js';
import {
  update,
  updateInScope,
  applyTagDiff,
  applyCrossRegionReplicaTagsDiff,
  applyTagDiffOnClient,
} from './dynamodb-globaltable/update.js';
import {
  applyAutoScalingDiff,
  probeRegisteredTargets,
  reconcileAutoScalingTargets,
  deregisterRemovedReplicaScalableTargets,
} from './dynamodb-globaltable/autoscaling.js';
import { deleteResource, deleteGlobalTableResource } from './dynamodb-globaltable/delete.js';
import {
  isSameResource,
  resourceIdentity,
  readTableIdIfExists,
  getAttribute,
  readUnsettled,
  readCurrentState,
} from './dynamodb-globaltable/read.js';
import { unsettledInTransition } from './dynamodb-globaltable/unsettled-transition.js';
import { canonicalizeReplicasForUnsettled } from './dynamodb-globaltable/replica-settled.js';
import {
  readReplicaSubSpecs,
  readReplicaPolicies,
  readAutoScalingSettings,
  importResource,
  settleReplicaTags,
} from './dynamodb-globaltable/read-support.js';
import { TAGS_BASELINE_REREAD_DELAYS_MS } from '../tags-own-write-baseline.js';
import {
  getDriftUnknownPaths,
  getDriftUnorderedPaths,
  canonicalizeDesiredProperties,
  canonicalizeDriftPair,
  canonicalizeDriftProperties,
  getDriftAbsentMeansDefaultKeys,
} from './dynamodb-globaltable/drift.js';
import { getMirroredMembers } from './dynamodb-globaltable/mirrored-reads.js';
import {
  waitForTableActive,
  waitForTableActiveAfterUpdate,
  waitForIndexesActive,
  waitForReplicaActive,
  waitForReplicaGone,
  readReplicaTableRetired,
  waitForTableGone,
} from './dynamodb-globaltable/waits.js';

export { type UnnamedLiveEntry } from './dynamodb-globaltable/projection.js';
export {
  localReplicaEntry,
  type ReplicationModeRead,
  readReplicationMode,
  replicationModeUpdate,
  replicationModeCorrection,
  replicaSettingsRefusal,
  extractLocalDeletionProtection,
  extractAnyDeletionProtection,
  readReplicaKmsMasterKeyId,
  readReplicaTableClass,
  UNUSABLE,
  readReplicaDeletionProtection,
  tableClassToSend,
  extractLocalTableClass,
} from './dynamodb-globaltable/replica-shape.js';
export {
  derivePerCallProvisionedThroughput,
  type DynamoDBScalableDimension,
  type AutoScalingTargetSpec,
  autoScalingTargetKey,
  autoScalingResourceId,
  autoScalingRetryDelays,
  GLOBAL_TABLE_ACTIVE_WAIT_ATTEMPTS,
  TABLE_GONE_WAIT_ATTEMPTS,
  replicaDeleteGoneWait,
  deleteTableRetryDelays,
  collectAutoScalingTargets,
  REPLICA_COPY_RELEASE_POLLS,
  REPLICA_COPY_RELEASE_POLL_MS,
  DELETION_PROTECTION_REFLIP_MS,
  relayedEncryptionChangeLimit,
  REPLICA_PROTECTION_SETTLE_POLLS,
  REPLICA_PROTECTION_SETTLE_POLL_MS,
  SETTLING_RETRY_ATTEMPTS,
  SETTLING_RETRY_INITIAL_MS,
  REPLICA_COPY_RELEASE_ATTEMPTS,
  isReplicaCopyExistsRefusal,
  withdrawReplicaIndexBlocks,
  replicationImpliedStreamSpecification,
  collectDesiredKeyAttributeNames,
} from './dynamodb-globaltable/capacity.js';
export {
  type ThroughputDiagnostic,
  deriveWriteCapacityUnits,
  deriveReadCapacityUnits,
  type CapacitySource,
  globalSecondaryIndexesShapeDetail,
} from './dynamodb-globaltable/throughput.js';
export {
  toSdkGlobalSecondaryIndexes,
  stripProvisionedCapacityKeys,
  retainUnsendableCapacityMembers,
  type RawOnDemandDeclaration,
  collectRawOnDemandDeclarations,
} from './dynamodb-globaltable/gsi.js';
export {
  collectUncomparableCapacityGsiNames,
  type LiveRecoveryBaselineOptions,
  buildLiveRecoveryGsiBaseline,
  toSdkReplicaGlobalSecondaryIndexes,
  type RawCeiling,
  collectTableOnDemandCeilings,
  diffReplicas,
  diffGlobalSecondaryIndexes,
} from './dynamodb-globaltable/gsi-diff.js';

const GLOBAL_TABLE_READBACK_KEYS = [
  'AttributeDefinitions',
  'BillingMode',
  'GlobalSecondaryIndexes',
  'KeySchema',
  'LocalSecondaryIndexes',
  'Replicas',
  'SSESpecification',
  'StreamSpecification',
  'TableName',
  'TimeToLiveSpecification',
  'VectorIndexes',
  'WriteOnDemandThroughputSettings',
  'WriteProvisionedThroughputSettings',
] as const;

export class DynamoDBGlobalTableProvider implements ResourceProvider {
  readonly marksEveryWrite = true;

  /**
   * `projectNamed` keeps only the nested members the record or the template declares, and finds the
   * tags a failed update added by itself.
   */
  unsettledReadHides(path: string): boolean {
    return path.includes('.') && !path.endsWith('.Tags');
  }
  dynamoDBClient: DynamoDBClient;

  createClient: Promise<DynamoDBClient> | undefined;

  readonly credentialConfig: CredentialConfig;

  logger: Logger = getLogger().child('DynamoDBGlobalTableProvider');

  regionalClientCache = new Map<string, DynamoDBClient>();

  kmsKeyManagerCache: SharedLookups<string | undefined> = new Map();

  kmsClientCache = new Map<string, KMSClient>();

  regionalAutoScalingClientCache = new Map<string, ApplicationAutoScalingClient>();

  /**
   * `update()` must drop the cached `StreamArn`: enabling a stream or changing its view type
   * changes it.
   */
  attributeCache = new Map<string, unknown>();

  /** Per physical id: the scaling targets a failed `update()` still owes. */
  readonly owedByFailedUpdate = new Map<string, ReadonlyMap<string, ReadonlySet<string>>>();

  /**
   * Keyed by physical id: a re-entered `delete()` must continue the same allowance, and tables are
   * deleted concurrently.
   */
  readonly deleteBudgets = new ElapsedBudgetRegistry();

  /**
   * Must survive a re-entered `delete()`, which sees protection already off because the first
   * attempt turned it off.
   */
  readonly protectionFlips = new ProtectionFlipRegistry();

  /**
   * Must survive a re-entered `delete()`: the source table no longer lists replicas already
   * dropped, though they may still be DELETING.
   */
  readonly droppedReplicaRegions = new Map<string, Set<string>>();

  readonly replicaTargetsPending = new Map<string, Set<string>>();

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::DynamoDB::GlobalTable',
      new Set([
        'TableName',
        'KeySchema',
        'AttributeDefinitions',
        'BillingMode',
        'StreamSpecification',
        'GlobalSecondaryIndexes',
        'LocalSecondaryIndexes',
        'SSESpecification',
        'Replicas',
        'TableClass',
        'TimeToLiveSpecification',
        'WriteProvisionedThroughputSettings',
        'WriteOnDemandThroughputSettings',
        'DeletionProtectionEnabled',
        'ReadOnDemandThroughputSettings',
        'ReadProvisionedThroughputSettings',
        'TableType',
        'VectorIndexes',
        'WarmThroughput',
      ]),
    ],
  ]);

  unhandledByDesign = new Map<string, ReadonlyMap<string, string>>([
    [
      'AWS::DynamoDB::GlobalTable',
      new Map<string, string>([
        [
          'MultiRegionConsistency',
          "MRSC does not fit the per-replica serial paths: measured 2026-11-01 (us-east-1 / us-east-2 / us-west-2), the replica and witness Creates must go out in ONE UpdateTable with the mode, a lone replica Delete is refused ('does not include all witnesses'), DeleteTable is refused until they are gone, TTL is refused, and the table carries no stream, which create()'s needsStream arm would enable. Stays on Cloud Control",
        ],
        [
          'GlobalTableWitnesses',
          'MRSC witness; same one-call UpdateTable shape as MultiRegionConsistency, measured 2026-11-01. Stays on Cloud Control',
        ],
        [
          'GlobalTableSourceArn',
          "Multi-account replica: CDK's TableV2MultiAccountReplica renders no KeySchema (which create() requires) and DynamoDB asks for a ResourcePolicy on the CreateTable (measured 2026-11-01), a cross-account path this provider cannot exercise. Stays on Cloud Control",
        ],
      ]),
    ],
  ]);

  /**
   * `region` pins the local client; the Cloud Control delete hand-off passes the region it has
   * vetted.
   */
  constructor(options?: { region?: string }) {
    const awsClients = getAwsClients();
    this.credentialConfig =
      (awsClients as { credentialConfig?: CredentialConfig }).credentialConfig ?? {};
    this.dynamoDBClient =
      options?.region !== undefined
        ? new DynamoDBClient({
            ...clientDefaultsFor(this.credentialConfig),
            region: options.region,
          })
        : awsClients.dynamoDB;
  }

  getCreateClient(...args: Parameters<typeof getCreateClient>) {
    return getCreateClient.call(this, ...args);
  }

  getMinResourceTimeoutMs(...args: Parameters<typeof getMinResourceTimeoutMs>) {
    return getMinResourceTimeoutMs.call(this, ...args);
  }

  getRegionalClient(...args: Parameters<typeof getRegionalClient>) {
    return getRegionalClient.call(this, ...args);
  }

  getRegionalAutoScalingClient(...args: Parameters<typeof getRegionalAutoScalingClient>) {
    return getRegionalAutoScalingClient.call(this, ...args);
  }

  localAutoScalingClient: ApplicationAutoScalingClient | undefined;

  getLocalAutoScalingClient(...args: Parameters<typeof getLocalAutoScalingClient>) {
    return getLocalAutoScalingClient.call(this, ...args);
  }

  replicaArnForRegion(...args: Parameters<typeof replicaArnForRegion>) {
    return replicaArnForRegion.call(this, ...args);
  }

  operationSinks(...args: Parameters<typeof operationSinks>) {
    return operationSinks.call(this, ...args);
  }

  wrapMaskedError(...args: Parameters<typeof wrapMaskedError>) {
    return wrapMaskedError.call(this, ...args);
  }

  cleanupFailureText(...args: Parameters<typeof cleanupFailureText>) {
    return cleanupFailureText.call(this, ...args);
  }

  wrapDeleteError(...args: Parameters<typeof wrapDeleteError>) {
    return wrapDeleteError.call(this, ...args);
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    createPreflight.call(this, logicalId, resourceType, properties, context);
  }

  refuseCreateAfterReads(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: RefuseCreateAfterReadsContext
  ): Promise<void> {
    return refuseCreateAfterReads.call(this, logicalId, resourceType, properties, context);
  }

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return create.call(this, logicalId, resourceType, properties, context);
  }

  rollBackCreatedTable(...args: Parameters<typeof rollBackCreatedTable>) {
    return rollBackCreatedTable.call(this, ...args);
  }

  reportThroughputDiagnostics(...args: Parameters<typeof reportThroughputDiagnostics>) {
    return reportThroughputDiagnostics.call(this, ...args);
  }

  warmThroughputForSend(...args: Parameters<typeof warmThroughputForSend>) {
    return warmThroughputForSend.call(this, ...args);
  }

  tableWarmThroughputForSend(...args: Parameters<typeof tableWarmThroughputForSend>) {
    return tableWarmThroughputForSend.call(this, ...args);
  }

  applyVectorIndexUpdates(...args: Parameters<typeof applyVectorIndexUpdates>) {
    return applyVectorIndexUpdates.call(this, ...args);
  }

  waitForVectorIndexesSettled(...args: Parameters<typeof waitForVectorIndexesSettled>) {
    return waitForVectorIndexesSettled.call(this, ...args);
  }

  addReplica(...args: Parameters<typeof addReplica>) {
    return addReplica.call(this, ...args);
  }

  setReplicaDeletionProtection(...args: Parameters<typeof setReplicaDeletionProtection>) {
    return setReplicaDeletionProtection.call(this, ...args);
  }

  sendReplicaDeletionProtection(...args: Parameters<typeof sendReplicaDeletionProtection>) {
    return sendReplicaDeletionProtection.call(this, ...args);
  }

  writeReplicaDeletionProtection(...args: Parameters<typeof writeReplicaDeletionProtection>) {
    return writeReplicaDeletionProtection.call(this, ...args);
  }

  waitForReplicaProtectionSettled(...args: Parameters<typeof waitForReplicaProtectionSettled>) {
    return waitForReplicaProtectionSettled.call(this, ...args);
  }

  convergeReplicaDeletionProtection(...args: Parameters<typeof convergeReplicaDeletionProtection>) {
    return convergeReplicaDeletionProtection.call(this, ...args);
  }

  convergeReplicaDisassociationProtection(
    ...args: Parameters<typeof convergeReplicaDisassociationProtection>
  ) {
    return convergeReplicaDisassociationProtection.call(this, ...args);
  }

  setReplicaDisassociationProtection(
    ...args: Parameters<typeof setReplicaDisassociationProtection>
  ) {
    return setReplicaDisassociationProtection.call(this, ...args);
  }

  convergeReplicaSettings(...args: Parameters<typeof convergeReplicaSettings>) {
    return convergeReplicaSettings.call(this, ...args);
  }

  applyReplicaKeys(...args: Parameters<typeof applyReplicaKeys>) {
    return applyReplicaKeys.call(this, ...args);
  }

  readLiveKeys(...args: Parameters<typeof readLiveKeys>) {
    return readLiveKeys.call(this, ...args);
  }

  replicaKeysRequest(...args: Parameters<typeof replicaKeysRequest>) {
    return replicaKeysRequest.call(this, ...args);
  }

  applyReplicaSettings(...args: Parameters<typeof applyReplicaSettings>) {
    return applyReplicaSettings.call(this, ...args);
  }

  sendReplicationMode(...args: Parameters<typeof sendReplicationMode>) {
    return sendReplicationMode.call(this, ...args);
  }

  applyReplicaIndexInsights(...args: Parameters<typeof applyReplicaIndexInsights>) {
    return applyReplicaIndexInsights.call(this, ...args);
  }

  readLiveReplicaSettings(...args: Parameters<typeof readLiveReplicaSettings>) {
    return readLiveReplicaSettings.call(this, ...args);
  }

  deleteOldStreamPolicy(...args: Parameters<typeof deleteOldStreamPolicy>) {
    return deleteOldStreamPolicy.call(this, ...args);
  }

  kinesisStreaming(...args: Parameters<typeof kinesisStreaming>) {
    return kinesisStreaming.call(this, ...args);
  }

  /**
   * A disabled Kinesis destination can still read ACTIVE or DISABLING; capturing the drift
   * baseline then records it.
   */
  kinesisDisableSettleDelaysMs: readonly number[] = Array<number>(30).fill(2000);

  waitForKinesisDisableSettled(...args: Parameters<typeof waitForKinesisDisableSettled>) {
    return waitForKinesisDisableSettled.call(this, ...args);
  }

  activeKinesisStreamArns(...args: Parameters<typeof activeKinesisStreamArns>) {
    return activeKinesisStreamArns.call(this, ...args);
  }

  sendReplicaSettingOp(...args: Parameters<typeof sendReplicaSettingOp>) {
    return sendReplicaSettingOp.call(this, ...args);
  }

  retrySettlingRefusal(...args: Parameters<typeof retrySettlingRefusal>) {
    return retrySettlingRefusal.call(this, ...args);
  }

  sendLocalSettingUpdate(...args: Parameters<typeof sendLocalSettingUpdate>) {
    return sendLocalSettingUpdate.call(this, ...args);
  }

  waitForGlobalTableSettled(...args: Parameters<typeof waitForGlobalTableSettled>) {
    return waitForGlobalTableSettled.call(this, ...args);
  }

  dropReplicaForDelete(...args: Parameters<typeof dropReplicaForDelete>) {
    return dropReplicaForDelete.call(this, ...args);
  }

  dropReplicasForDelete(...args: Parameters<typeof dropReplicasForDelete>) {
    return dropReplicasForDelete.call(this, ...args);
  }

  dropAllReplicasAtOnce(...args: Parameters<typeof dropAllReplicasAtOnce>) {
    return dropAllReplicasAtOnce.call(this, ...args);
  }

  protectedRegionsBeforeDelete(...args: Parameters<typeof protectedRegionsBeforeDelete>) {
    return protectedRegionsBeforeDelete.call(this, ...args);
  }

  restoreReplicaDeletionProtection(...args: Parameters<typeof restoreReplicaDeletionProtection>) {
    return restoreReplicaDeletionProtection.call(this, ...args);
  }

  waitForRegionalCopyReleased(...args: Parameters<typeof waitForRegionalCopyReleased>) {
    return waitForRegionalCopyReleased.call(this, ...args);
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

  updateInScope(...args: Parameters<typeof updateInScope>) {
    return updateInScope.call(this, ...args);
  }

  applyTagDiff(...args: Parameters<typeof applyTagDiff>) {
    return applyTagDiff.call(this, ...args);
  }

  applyCrossRegionReplicaTagsDiff(...args: Parameters<typeof applyCrossRegionReplicaTagsDiff>) {
    return applyCrossRegionReplicaTagsDiff.call(this, ...args);
  }

  applyTagDiffOnClient(...args: Parameters<typeof applyTagDiffOnClient>) {
    return applyTagDiffOnClient.call(this, ...args);
  }

  applyAutoScalingDiff(...args: Parameters<typeof applyAutoScalingDiff>) {
    return applyAutoScalingDiff.call(this, ...args);
  }

  autoScalingClientForRegion(...args: Parameters<typeof autoScalingClientForRegion>) {
    return autoScalingClientForRegion.call(this, ...args);
  }

  probeRegisteredTargets(...args: Parameters<typeof probeRegisteredTargets>) {
    return probeRegisteredTargets.call(this, ...args);
  }

  reconcileAutoScalingTargets(...args: Parameters<typeof reconcileAutoScalingTargets>) {
    return reconcileAutoScalingTargets.call(this, ...args);
  }

  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteResource.call(this, logicalId, physicalId, resourceType, _properties, context);
  }

  deleteGlobalTableResource(...args: Parameters<typeof deleteGlobalTableResource>) {
    return deleteGlobalTableResource.call(this, ...args);
  }

  isSameResource(...args: Parameters<typeof isSameResource>) {
    return isSameResource.call(this, ...args);
  }

  resourceIdentity(...args: Parameters<typeof resourceIdentity>) {
    return resourceIdentity.call(this, ...args);
  }

  readTableIdIfExists(...args: Parameters<typeof readTableIdIfExists>) {
    return readTableIdIfExists.call(this, ...args);
  }

  getAttribute(...args: Parameters<typeof getAttribute>) {
    return getAttribute.call(this, ...args);
  }

  readUnsettled(...args: Parameters<typeof readUnsettled>) {
    return readUnsettled.call(this, ...args);
  }

  unsettledInTransition(...args: Parameters<typeof unsettledInTransition>) {
    return unsettledInTransition.call(this, ...args);
  }

  canonicalizeUnsettledProperties(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return resourceType === 'AWS::DynamoDB::GlobalTable'
      ? canonicalizeReplicasForUnsettled(properties)
      : properties;
  }

  getDriftLateReadPaths(): string[] {
    return [
      'Replicas.[Region].ResourcePolicy',
      'Replicas.[Region].ReplicaStreamSpecification.ResourcePolicy',
    ];
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return GLOBAL_TABLE_READBACK_KEYS;
  }

  readCurrentState(...args: Parameters<typeof readCurrentState>) {
    return readCurrentState.call(this, ...args);
  }

  readReplicaSubSpecs(...args: Parameters<typeof readReplicaSubSpecs>) {
    return readReplicaSubSpecs.call(this, ...args);
  }

  policyRereadDelaysMs: readonly number[] = [500, 1000, 2000];

  readReplicaPolicies(...args: Parameters<typeof readReplicaPolicies>) {
    return readReplicaPolicies.call(this, ...args);
  }

  tagsBaselineRereadDelaysMs: readonly number[] = TAGS_BASELINE_REREAD_DELAYS_MS;

  settleReplicaTags(...args: Parameters<typeof settleReplicaTags>) {
    return settleReplicaTags.call(this, ...args);
  }

  readAutoScalingSettings(...args: Parameters<typeof readAutoScalingSettings>) {
    return readAutoScalingSettings.call(this, ...args);
  }

  getMirroredMembers(...args: Parameters<typeof getMirroredMembers>) {
    return getMirroredMembers.call(this, ...args);
  }

  getDriftUnknownPaths(...args: Parameters<typeof getDriftUnknownPaths>) {
    return getDriftUnknownPaths.call(this, ...args);
  }

  getDriftUnorderedPaths(...args: Parameters<typeof getDriftUnorderedPaths>) {
    return getDriftUnorderedPaths.call(this, ...args);
  }

  canonicalizeDesiredProperties(...args: Parameters<typeof canonicalizeDesiredProperties>) {
    return canonicalizeDesiredProperties.call(this, ...args);
  }

  canonicalizeDriftProperties(...args: Parameters<typeof canonicalizeDriftProperties>) {
    return canonicalizeDriftProperties.call(this, ...args);
  }

  canonicalizeDriftPair(...args: Parameters<typeof canonicalizeDriftPair>) {
    return canonicalizeDriftPair.call(this, ...args);
  }

  kmsClientFor(...args: Parameters<typeof kmsClientFor>) {
    return kmsClientFor.call(this, ...args);
  }

  kmsKeyManager(...args: Parameters<typeof kmsKeyManager>) {
    return kmsKeyManager.call(this, ...args);
  }

  getDriftAbsentMeansDefaultKeys(...args: Parameters<typeof getDriftAbsentMeansDefaultKeys>) {
    return getDriftAbsentMeansDefaultKeys.call(this, ...args);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importResource.call(this, input);
  }

  waitForTableActive(...args: Parameters<typeof waitForTableActive>) {
    return waitForTableActive.call(this, ...args);
  }

  waitForTableActiveAfterUpdate(...args: Parameters<typeof waitForTableActiveAfterUpdate>) {
    return waitForTableActiveAfterUpdate.call(this, ...args);
  }

  waitForIndexesActive(...args: Parameters<typeof waitForIndexesActive>) {
    return waitForIndexesActive.call(this, ...args);
  }

  waitForReplicaActive(...args: Parameters<typeof waitForReplicaActive>) {
    return waitForReplicaActive.call(this, ...args);
  }

  waitForReplicaGone(...args: Parameters<typeof waitForReplicaGone>) {
    return waitForReplicaGone.call(this, ...args);
  }

  deregisterRemovedReplicaScalableTargets(
    ...args: Parameters<typeof deregisterRemovedReplicaScalableTargets>
  ) {
    return deregisterRemovedReplicaScalableTargets.call(this, ...args);
  }

  readReplicaTableRetired(...args: Parameters<typeof readReplicaTableRetired>) {
    return readReplicaTableRetired.call(this, ...args);
  }

  waitForTableGone(...args: Parameters<typeof waitForTableGone>) {
    return waitForTableGone.call(this, ...args);
  }
}
