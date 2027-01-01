import {
  DynamoDBClient,
  type ApproximateCreationDateTimePrecision,
} from '@aws-sdk/client-dynamodb';
import { getLogger } from '../../utils/logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { clientDefaultsFor, type CredentialConfig } from '../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { isAuxiliaryFailure } from '../auxiliary-failure.js';
import type { DeleteContext } from '../region-check.js';
import { TABLE_INDEX_NOUN, relayedIndexBusyDelete } from '../dynamodb-index-busy-delete.js';
import {
  DYNAMODB_DELETE_MIN_RESOURCE_TIMEOUT_MS,
  ProtectionFlipRegistry,
} from './dynamodb-delete-budget.js';
import { ElapsedBudgetRegistry } from '../../utils/elapsed-budget.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  CreateContext,
  UpdateContext,
  SecretMasker,
  ReadCurrentStateContext,
  ResourceNotFound,
  ResourceIdentityVerdict,
} from '../../types/resource.js';
import { create, createPreflight, rollBackCreatedTable } from './dynamodb-table/create.js';
import {
  deleteResource,
  deleteTableResource,
  waitForNameReleased,
} from './dynamodb-table/delete.js';
import {
  canonicalizeDriftPair,
  canonicalizeDriftProperties,
  getDriftUnknownPaths,
  getDriftUnorderedPaths,
  readUnsettled,
  unsettledInTransition,
} from './dynamodb-table/drift.js';
import {
  applyGsiUpdates,
  applyVectorIndexUpdates,
  runGsiOps,
} from './dynamodb-table/gsi-updates.js';
import {
  getAttribute,
  importResource,
  isSameResource,
  readTableIdIfExists,
  resourceIdentity,
} from './dynamodb-table/identity.js';
import {
  coerceIndexCapacityBlock,
  coerceIndexThroughputForCreate,
  coerceWarmThroughputForSend,
  indexCapacityForSend,
  indexCeilingForSend,
  indexScope,
  warnUndeclaredLiveIndexes,
} from './dynamodb-table/index-throughput.js';
import {
  coerceOnDemandCeilingsForSend,
  skipWarmThroughputDecrease,
  skipZeroCapacityIndexUpdate,
  warmThroughputOpFor,
  warnRefusedWarmThroughput,
  warnUnusableOnDemandCeiling,
  warnUnusableProvisionedCapacity,
} from './dynamodb-table/index-warnings.js';
import {
  applyKinesisStreamingDestination,
  updateKinesisStreamingPrecision,
  waitForKinesisDestinationSettled,
  waitForKinesisDisableSettled,
} from './dynamodb-table/kinesis.js';
import {
  reAskUntilSettled,
  readCurrentState,
  readIndexContributorInsights,
  readKinesisStreamSpecification,
  readPointInTimeRecovery,
  readStreamMembers,
  readTableContributorInsights,
  readTableResourcePolicy,
  readTableTags,
  readTimeToLive,
} from './dynamodb-table/read-current-state.js';
import {
  applyContributorInsights,
  applyIndexContributorInsights,
  applyStreamMembers,
  describeLatestStreamArn,
  resolveMintedStreamArn,
  sendContributorInsightsOp,
  sendStreamMemberOp,
} from './dynamodb-table/streams.js';
import {
  applyPointInTimeRecovery,
  applyResourcePolicy,
  applyTagDiff,
  applyTimeToLive,
  assertNoActiveTtlAttributeNameChange,
  retryOnTransientControlPlane,
} from './dynamodb-table/table-settings.js';
import { update } from './dynamodb-table/update.js';
import {
  settleWrittenTags,
  type TagWrite,
  TAGS_BASELINE_REREAD_DELAYS_MS,
} from '../tags-own-write-baseline.js';
import { warnUnsettledMember } from '../settle-after-own-write.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import {
  waitForTableActive,
  waitForTableActiveAfterUpdate,
  waitForTableAndIndexesActive,
  waitForTableSseSettled,
} from './dynamodb-table/waits.js';
import type { Logger } from '../../types/config.js';

export { projectIndexesOnto } from './dynamodb-table/indexes.js';
export {
  TABLE_ACTIVE_WAIT_ATTEMPTS,
  deleteTableRetryDelays,
  mapSSESpecification,
  sseSpecificationToSend,
  tableDeleteGoneWait,
  tableNameReleaseWait,
} from './dynamodb-table/table-helpers.js';

// `PointInTimeRecoverySpecification` is omitted: absent on an unknown status, it would read as the
// disabled default.
const TABLE_KEYS: readonly string[] = [
  'AttributeDefinitions',
  'BillingMode',
  'ContributorInsightsSpecification',
  'DeletionProtectionEnabled',
  'GlobalSecondaryIndexes',
  'KeySchema',
  'KinesisStreamSpecification',
  'LocalSecondaryIndexes',
  'OnDemandThroughput',
  'ProvisionedThroughput',
  'ResourcePolicy',
  'SSESpecification',
  'StreamSpecification',
  'TableClass',
  'TableName',
  'Tags',
  'TimeToLiveSpecification',
  'VectorIndexes',
];

const READ_ONLY_WHERE_DECLARED: ReadonlySet<string> = new Set([
  'StreamSpecification.ResourcePolicy',
  'StreamSpecification.Tags',
  'GlobalSecondaryIndexes.ProvisionedThroughput',
  'GlobalSecondaryIndexes.OnDemandThroughput',
  'GlobalSecondaryIndexes.WarmThroughput',
  'GlobalSecondaryIndexes.ContributorInsightsSpecification',
]);

export class DynamoDBTableProvider implements ResourceProvider {
  readonly marksEveryWrite = true;

  unsettledReadHides(path: string): boolean {
    return READ_ONLY_WHERE_DECLARED.has(path);
  }
  dynamoDBClient: DynamoDBClient;
  private createClient: Promise<DynamoDBClient> | undefined;
  private readonly credentialConfig: CredentialConfig;
  logger: Logger = getLogger().child('DynamoDBTableProvider');

  /**
   * `build` must pass `error` as `cause` and be side-effect free (it runs twice). Thrown messages
   * are persisted, so AWS text goes only to debug, masked.
   */
  wrapCaughtError(
    mask: SecretMasker | undefined,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    const m = maskerOrIdentity(mask);
    if (!failure.redacted) return wrapMaskedAwsError(m, error, build);
    this.logger.debug(m(build(m(failure.detail)).message));
    const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
    const wrapped = build(
      `${m(failure.summary)}${relay}${relayedIndexBusyDelete(failure.detail, TABLE_INDEX_NOUN)}`
    );
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }
  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::DynamoDB::Table',
      new Set([
        'TableName',
        'KeySchema',
        'AttributeDefinitions',
        'BillingMode',
        'ProvisionedThroughput',
        'OnDemandThroughput',
        'WarmThroughput',
        'StreamSpecification',
        'GlobalSecondaryIndexes',
        'LocalSecondaryIndexes',
        'SSESpecification',
        'Tags',
        'DeletionProtectionEnabled',
        'TableClass',
        'PointInTimeRecoverySpecification',
        'TimeToLiveSpecification',
        'ResourcePolicy',
        'KinesisStreamSpecification',
        'ContributorInsightsSpecification',
        'VectorIndexes',
      ]),
    ],
  ]);

  unhandledByDesign = new Map<string, ReadonlyMap<string, string>>([
    [
      'AWS::DynamoDB::Table',
      new Map<string, string>([
        [
          'ImportSourceSpecification',
          'S3 import uses the separate ImportTable API (not CreateTable) and is create-only with no readback; deferred to a dedicated import-from-S3 PR',
        ],
      ]),
    ],
  ]);

  /**
   * Keyed by physical id: a re-entered delete() must not get a fresh budget, and one instance
   * deletes tables concurrently.
   */
  readonly deleteBudgets = new ElapsedBudgetRegistry();

  /**
   * Keyed like deleteBudgets: a re-entered delete() sees protection already off because the first
   * attempt turned it off.
   */
  readonly protectionFlips = new ProtectionFlipRegistry();

  /** Every call must use this client or getCreateClient()'s, so all of them hit the same region. */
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

  /**
   * CreateTable has no idempotency token: an SDK replay of a 5xx collides with its own table, so
   * this client does not retry 5xx.
   */
  getCreateClient(): Promise<DynamoDBClient> {
    this.createClient ??= this.dynamoDBClient.config.region().then(
      (region) =>
        withoutServerErrorRetries(
          new DynamoDBClient({ ...clientDefaultsFor(this.credentialConfig), region })
        ),
      (error: unknown) => {
        this.createClient = undefined;
        throw error;
      }
    );
    return this.createClient;
  }

  getMinResourceTimeoutMs(): number {
    return DYNAMODB_DELETE_MIN_RESOURCE_TIMEOUT_MS;
  }

  /**
   * create()'s pre-flight; must run before a destroy-then-create replacement deletes the old
   * table.
   */
  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    createPreflight.call(this, logicalId, resourceType, properties, context);
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return create.call(this, logicalId, resourceType, properties, context);
  }

  rollBackCreatedTable(
    ...args: Parameters<typeof rollBackCreatedTable>
  ): ReturnType<typeof rollBackCreatedTable> {
    return rollBackCreatedTable.call(this, ...args);
  }

  async update(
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

  async waitForNameReleased(
    logicalId: string,
    physicalId: string,
    _resourceType: string,
    context: { isInterrupted: () => boolean; maskSecrets?: (text: string) => string }
  ): Promise<void> {
    return waitForNameReleased.call(this, logicalId, physicalId, _resourceType, context);
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteResource.call(this, logicalId, physicalId, resourceType, _properties, context);
  }

  deleteTableResource(
    ...args: Parameters<typeof deleteTableResource>
  ): ReturnType<typeof deleteTableResource> {
    return deleteTableResource.call(this, ...args);
  }

  applyTagDiff(...args: Parameters<typeof applyTagDiff>): ReturnType<typeof applyTagDiff> {
    return applyTagDiff.call(this, ...args);
  }

  applyPointInTimeRecovery(
    ...args: Parameters<typeof applyPointInTimeRecovery>
  ): ReturnType<typeof applyPointInTimeRecovery> {
    return applyPointInTimeRecovery.call(this, ...args);
  }

  retryOnTransientControlPlane<T>(
    ...args: Parameters<typeof retryOnTransientControlPlane<T>>
  ): ReturnType<typeof retryOnTransientControlPlane<T>> {
    return (retryOnTransientControlPlane<T>).call(this, ...args);
  }

  assertNoActiveTtlAttributeNameChange(
    ...args: Parameters<typeof assertNoActiveTtlAttributeNameChange>
  ): ReturnType<typeof assertNoActiveTtlAttributeNameChange> {
    return assertNoActiveTtlAttributeNameChange.call(this, ...args);
  }

  applyTimeToLive(...args: Parameters<typeof applyTimeToLive>): ReturnType<typeof applyTimeToLive> {
    return applyTimeToLive.call(this, ...args);
  }

  extractResourcePolicyDocument(spec: unknown): string | undefined {
    if (spec === undefined || spec === null) return undefined;
    const s = spec as Record<string, unknown>;
    const doc = s['PolicyDocument'];
    if (doc === undefined || doc === null) return undefined;
    return typeof doc === 'string' ? doc : JSON.stringify(doc);
  }

  applyResourcePolicy(
    ...args: Parameters<typeof applyResourcePolicy>
  ): ReturnType<typeof applyResourcePolicy> {
    return applyResourcePolicy.call(this, ...args);
  }

  applyKinesisStreamingDestination(
    ...args: Parameters<typeof applyKinesisStreamingDestination>
  ): ReturnType<typeof applyKinesisStreamingDestination> {
    return applyKinesisStreamingDestination.call(this, ...args);
  }

  waitForKinesisDisableSettled(
    ...args: Parameters<typeof waitForKinesisDisableSettled>
  ): ReturnType<typeof waitForKinesisDisableSettled> {
    return waitForKinesisDisableSettled.call(this, ...args);
  }

  extractKinesisStreamArn(spec: unknown): string | undefined {
    if (spec === undefined || spec === null) return undefined;
    const arn = (spec as Record<string, unknown>)['StreamArn'];
    return typeof arn === 'string' ? arn : undefined;
  }

  extractKinesisPrecision(spec: unknown): ApproximateCreationDateTimePrecision | undefined {
    if (spec === undefined || spec === null) return undefined;
    const precision = (spec as Record<string, unknown>)['ApproximateCreationDateTimePrecision'];
    return typeof precision === 'string'
      ? (precision as ApproximateCreationDateTimePrecision)
      : undefined;
  }

  updateKinesisStreamingPrecision(
    ...args: Parameters<typeof updateKinesisStreamingPrecision>
  ): ReturnType<typeof updateKinesisStreamingPrecision> {
    return updateKinesisStreamingPrecision.call(this, ...args);
  }

  waitForKinesisDestinationSettled(
    ...args: Parameters<typeof waitForKinesisDestinationSettled>
  ): ReturnType<typeof waitForKinesisDestinationSettled> {
    return waitForKinesisDestinationSettled.call(this, ...args);
  }

  extractStreamViewType(spec: unknown): string | undefined {
    if (spec === undefined || spec === null) return undefined;
    const viewType = (spec as Record<string, unknown>)['StreamViewType'];
    return typeof viewType === 'string' && viewType.length > 0 ? viewType : undefined;
  }

  applyStreamMembers(
    ...args: Parameters<typeof applyStreamMembers>
  ): ReturnType<typeof applyStreamMembers> {
    return applyStreamMembers.call(this, ...args);
  }

  sendStreamMemberOp(
    ...args: Parameters<typeof sendStreamMemberOp>
  ): ReturnType<typeof sendStreamMemberOp> {
    return sendStreamMemberOp.call(this, ...args);
  }

  resolveMintedStreamArn(
    ...args: Parameters<typeof resolveMintedStreamArn>
  ): ReturnType<typeof resolveMintedStreamArn> {
    return resolveMintedStreamArn.call(this, ...args);
  }

  describeLatestStreamArn(
    ...args: Parameters<typeof describeLatestStreamArn>
  ): ReturnType<typeof describeLatestStreamArn> {
    return describeLatestStreamArn.call(this, ...args);
  }

  applyContributorInsights(
    ...args: Parameters<typeof applyContributorInsights>
  ): ReturnType<typeof applyContributorInsights> {
    return applyContributorInsights.call(this, ...args);
  }

  applyIndexContributorInsights(
    ...args: Parameters<typeof applyIndexContributorInsights>
  ): ReturnType<typeof applyIndexContributorInsights> {
    return applyIndexContributorInsights.call(this, ...args);
  }

  sendContributorInsightsOp(
    ...args: Parameters<typeof sendContributorInsightsOp>
  ): ReturnType<typeof sendContributorInsightsOp> {
    return sendContributorInsightsOp.call(this, ...args);
  }

  waitForTableActive(
    ...args: Parameters<typeof waitForTableActive>
  ): ReturnType<typeof waitForTableActive> {
    return waitForTableActive.call(this, ...args);
  }

  waitForTableActiveAfterUpdate(
    ...args: Parameters<typeof waitForTableActiveAfterUpdate>
  ): ReturnType<typeof waitForTableActiveAfterUpdate> {
    return waitForTableActiveAfterUpdate.call(this, ...args);
  }

  waitForTableSseSettled(
    ...args: Parameters<typeof waitForTableSseSettled>
  ): ReturnType<typeof waitForTableSseSettled> {
    return waitForTableSseSettled.call(this, ...args);
  }

  waitForTableAndIndexesActive(
    ...args: Parameters<typeof waitForTableAndIndexesActive>
  ): ReturnType<typeof waitForTableAndIndexesActive> {
    return waitForTableAndIndexesActive.call(this, ...args);
  }

  applyVectorIndexUpdates(
    ...args: Parameters<typeof applyVectorIndexUpdates>
  ): ReturnType<typeof applyVectorIndexUpdates> {
    return applyVectorIndexUpdates.call(this, ...args);
  }

  applyGsiUpdates(...args: Parameters<typeof applyGsiUpdates>): ReturnType<typeof applyGsiUpdates> {
    return applyGsiUpdates.call(this, ...args);
  }

  coerceWarmThroughputForSend(
    ...args: Parameters<typeof coerceWarmThroughputForSend>
  ): ReturnType<typeof coerceWarmThroughputForSend> {
    return coerceWarmThroughputForSend.call(this, ...args);
  }

  indexScope(...args: Parameters<typeof indexScope>): ReturnType<typeof indexScope> {
    return indexScope.call(this, ...args);
  }

  warnUndeclaredLiveIndexes(
    ...args: Parameters<typeof warnUndeclaredLiveIndexes>
  ): ReturnType<typeof warnUndeclaredLiveIndexes> {
    return warnUndeclaredLiveIndexes.call(this, ...args);
  }

  vectorIndexScopeAt(indexName: unknown, physicalId: string, maskSecrets: SecretMasker): string {
    const name = typeof indexName === 'string' ? maskSecrets(indexName) : '<unnamed>';
    return `vector index ${name} on DynamoDB table ${maskSecrets(physicalId)}`;
  }

  indexScopeAt(indexName: unknown, physicalId: string, maskSecrets: SecretMasker): string {
    const name = typeof indexName === 'string' ? maskSecrets(indexName) : '<unnamed>';
    return `GSI ${name} on DynamoDB table ${physicalId}`;
  }

  indexCapacityForSend(
    ...args: Parameters<typeof indexCapacityForSend>
  ): ReturnType<typeof indexCapacityForSend> {
    return indexCapacityForSend.call(this, ...args);
  }

  indexCeilingForSend(
    ...args: Parameters<typeof indexCeilingForSend>
  ): ReturnType<typeof indexCeilingForSend> {
    return indexCeilingForSend.call(this, ...args);
  }

  coerceIndexThroughputForCreate(
    ...args: Parameters<typeof coerceIndexThroughputForCreate>
  ): ReturnType<typeof coerceIndexThroughputForCreate> {
    return coerceIndexThroughputForCreate.call(this, ...args);
  }

  coerceIndexCapacityBlock(
    ...args: Parameters<typeof coerceIndexCapacityBlock>
  ): ReturnType<typeof coerceIndexCapacityBlock> {
    return coerceIndexCapacityBlock.call(this, ...args);
  }

  coerceOnDemandCeilingsForSend(
    ...args: Parameters<typeof coerceOnDemandCeilingsForSend>
  ): ReturnType<typeof coerceOnDemandCeilingsForSend> {
    return coerceOnDemandCeilingsForSend.call(this, ...args);
  }

  warnUnusableOnDemandCeiling(
    ...args: Parameters<typeof warnUnusableOnDemandCeiling>
  ): ReturnType<typeof warnUnusableOnDemandCeiling> {
    return warnUnusableOnDemandCeiling.call(this, ...args);
  }

  warnUnusableProvisionedCapacity(
    ...args: Parameters<typeof warnUnusableProvisionedCapacity>
  ): ReturnType<typeof warnUnusableProvisionedCapacity> {
    return warnUnusableProvisionedCapacity.call(this, ...args);
  }

  warnRefusedWarmThroughput(
    ...args: Parameters<typeof warnRefusedWarmThroughput>
  ): ReturnType<typeof warnRefusedWarmThroughput> {
    return warnRefusedWarmThroughput.call(this, ...args);
  }

  skipZeroCapacityIndexUpdate(
    ...args: Parameters<typeof skipZeroCapacityIndexUpdate>
  ): ReturnType<typeof skipZeroCapacityIndexUpdate> {
    return skipZeroCapacityIndexUpdate.call(this, ...args);
  }

  warmThroughputOpFor(
    ...args: Parameters<typeof warmThroughputOpFor>
  ): ReturnType<typeof warmThroughputOpFor> {
    return warmThroughputOpFor.call(this, ...args);
  }

  runGsiOps(...args: Parameters<typeof runGsiOps>): ReturnType<typeof runGsiOps> {
    return runGsiOps.call(this, ...args);
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    return getAttribute.call(this, physicalId, _resourceType, attributeName);
  }

  async isSameResource(
    journaledPhysicalId: string,
    record: { physicalId: string },
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<ResourceIdentityVerdict> {
    return isSameResource.call(this, journaledPhysicalId, record, resourceType, context);
  }

  async resourceIdentity(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<string | ResourceNotFound | undefined> {
    return resourceIdentity.call(this, physicalId, resourceType, context);
  }

  readTableIdIfExists(
    ...args: Parameters<typeof readTableIdIfExists>
  ): ReturnType<typeof readTableIdIfExists> {
    return readTableIdIfExists.call(this, ...args);
  }

  skipWarmThroughputDecrease(
    ...args: Parameters<typeof skipWarmThroughputDecrease>
  ): ReturnType<typeof skipWarmThroughputDecrease> {
    return skipWarmThroughputDecrease.call(this, ...args);
  }

  getDriftUnorderedPaths(resourceType: string): string[] {
    return getDriftUnorderedPaths.call(this, resourceType);
  }

  getDriftUnknownPaths(resourceType: string, properties?: Record<string, unknown>): string[] {
    return getDriftUnknownPaths.call(this, resourceType, properties);
  }

  canonicalizeDriftProperties(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return canonicalizeDriftProperties.call(this, resourceType, properties);
  }

  async canonicalizeDriftPair(
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>,
    properties?: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    return canonicalizeDriftPair.call(this, resourceType, baseline, aws, properties);
  }

  /** AWS names the mode of a provisioned table only once it has been switched. */
  spellUnsetAsBaseline(
    _resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>
  ): Record<string, unknown> {
    if (aws['BillingMode'] !== 'PROVISIONED' || Object.hasOwn(baseline, 'BillingMode')) return aws;
    const { BillingMode: _named, ...rest } = aws;
    return rest;
  }

  async readUnsettled(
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

  async unsettledInTransition(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    names: ReadonlySet<string>
  ): Promise<ReadonlySet<string>> {
    return unsettledInTransition.call(this, physicalId, _logicalId, _resourceType, names);
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, _logicalId, _resourceType, properties, context);
  }

  getDriftReadbackKeys(resourceType: string): readonly string[] {
    return resourceType === 'AWS::DynamoDB::Table' ? TABLE_KEYS : [];
  }

  readTableTags(...args: Parameters<typeof readTableTags>): ReturnType<typeof readTableTags> {
    return readTableTags.call(this, ...args);
  }
  protected tagsBaselineRereadDelaysMs: readonly number[] = TAGS_BASELINE_REREAD_DELAYS_MS;
  readTableTagsBaseline(
    tableArn: string,
    written: TagWrite,
    logicalId: string
  ): ReturnType<typeof readTableTags> {
    const read = (): ReturnType<typeof readTableTags> => this.readTableTags(tableArn);
    // Positional, not an options literal: gen-nested-key-coverage reads object literals in
    // readCurrentState paths as reverse-map keys.
    return settleWrittenTags(
      read,
      read,
      written,
      this.tagsBaselineRereadDelaysMs,
      () => warnUnsettledMember(this.logger, logicalId, 'AWS::DynamoDB::Table', 'Tags'),
      (answer) => answer === RESOURCE_NOT_FOUND
    );
  }

  readPointInTimeRecovery(
    ...args: Parameters<typeof readPointInTimeRecovery>
  ): ReturnType<typeof readPointInTimeRecovery> {
    return readPointInTimeRecovery.call(this, ...args);
  }

  readTimeToLive(...args: Parameters<typeof readTimeToLive>): ReturnType<typeof readTimeToLive> {
    return readTimeToLive.call(this, ...args);
  }

  readTableResourcePolicy(
    ...args: Parameters<typeof readTableResourcePolicy>
  ): ReturnType<typeof readTableResourcePolicy> {
    return readTableResourcePolicy.call(this, ...args);
  }

  readKinesisStreamSpecification(
    ...args: Parameters<typeof readKinesisStreamSpecification>
  ): ReturnType<typeof readKinesisStreamSpecification> {
    return readKinesisStreamSpecification.call(this, ...args);
  }

  readTableContributorInsights(
    ...args: Parameters<typeof readTableContributorInsights>
  ): ReturnType<typeof readTableContributorInsights> {
    return readTableContributorInsights.call(this, ...args);
  }

  readIndexContributorInsights(
    ...args: Parameters<typeof readIndexContributorInsights>
  ): ReturnType<typeof readIndexContributorInsights> {
    return readIndexContributorInsights.call(this, ...args);
  }

  protected streamMemberRereadDelaysMs: readonly number[] = [500, 1000, 2000];

  reAskUntilSettled<T>(
    ...args: Parameters<typeof reAskUntilSettled<T>>
  ): ReturnType<typeof reAskUntilSettled<T>> {
    return (reAskUntilSettled<T>).call(this, ...args);
  }

  readStreamMembers(
    ...args: Parameters<typeof readStreamMembers>
  ): ReturnType<typeof readStreamMembers> {
    return readStreamMembers.call(this, ...args);
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importResource.call(this, input);
  }
}
