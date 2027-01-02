import { confirmTableForRetry } from '../../dynamodb-retry-identity.js';
import { timePhase } from '../../../utils/phase-timings.js';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  type CreateTableCommandInput,
  type KeySchemaElement,
  type AttributeDefinition,
  type GlobalSecondaryIndex,
  type LocalSecondaryIndex,
  type StreamSpecification,
  type Tag,
} from '@aws-sdk/client-dynamodb';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { ttlEnableWithoutNameRefusal } from '../../dynamodb-ttl.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { generatedNameFor } from '../../resource-name.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { coerceCfnBoolean, replayWarn, requireConfigString } from '../../config-shape.js';
import {
  contributorInsightsRefusals,
  stripIndexContributorInsights,
} from '../../dynamodb-contributor-insights.js';
import { streamMemberRefusals } from '../../dynamodb-stream-members.js';
import {
  DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS,
  VECTOR_INDEX_BUSY_REARM_MAX_ATTEMPTS,
  TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
  DELETE_INDEX_WAIT_PROCEED_NOTE,
  TABLE_INDEX_NOUN,
  acceptResentTableDelete,
  deleteTableWithIndexBusyRetry,
  maskedLogger,
  waitForIndexesSettled,
} from '../../dynamodb-index-busy-delete.js';
import {
  DYNAMODB_DELETE_DEADLINE_MARGIN_MS,
  beginDeleteWait,
  resolveDynamoDbDeleteBudgetClock,
  resolveDynamoDbDeleteBudgetMs,
} from '../dynamodb-delete-budget.js';
import { ElapsedBudget } from '../../../utils/elapsed-budget.js';
import {
  continueAfterDeadline,
  enclosingDeadlineRemainingMs,
} from '../../../deployment/resource-deadline.js';
import type { ResourceCreateResult, CreateContext, SecretMasker } from '../../../types/resource.js';
import { vectorIndexesForCreate } from '../../dynamodb-vector-indexes.js';
import type { DynamoDBTableProvider } from '../dynamodb-table-provider.js';
import { onDemandCeilingRefusal, tableCapacityForSend } from './capacity.js';
import { deletionProtectionRefusal } from './indexes.js';
import {
  deleteTableRetryDelays,
  mapSSESpecification,
  pointInTimeRecoveryRefusal,
  sseSpecificationRefusal,
} from './table-helpers.js';
import { withoutRefusedEmptyLists } from '../../refused-empty-lists.js';

function wrapTableCreateError(
  provider: DynamoDBTableProvider,
  maskSecrets: SecretMasker,
  error: unknown,
  logicalId: string,
  resourceType: string,
  tableName: string
): ProvisioningError {
  const cause = error instanceof Error ? error : undefined;
  return error instanceof ProvisioningError
    ? error
    : provider.wrapCaughtError(
        maskSecrets,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create DynamoDB table ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            tableName,
            cause
          )
      );
}

interface TableCreatePreflight {
  desiredTags: ReturnType<typeof refuseMalformedDesiredTags>;
  tableName: string;
  keySchema: KeySchemaElement[];
  attributeDefinitions: AttributeDefinition[];
  billingMode: string;
  sseCreateRefusal: string | undefined;
}

/**
 * Must make no AWS call: a destroy-then-create replacement runs this before deleting the old
 * table.
 */
export function createPreflight(
  this: DynamoDBTableProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): TableCreatePreflight {
  const maskSecrets: SecretMasker = context?.maskSecrets ?? ((text) => text);
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);

  const tableName =
    (properties['TableName'] as string | undefined) ||
    generatedNameFor('AWS::DynamoDB::Table', logicalId);
  const keySchema = properties['KeySchema'] as KeySchemaElement[] | undefined;
  const attributeDefinitions = properties['AttributeDefinitions'] as
    | AttributeDefinition[]
    | undefined;

  if (!keySchema) {
    throw new ProvisioningError(
      `KeySchema is required for DynamoDB table ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  if (!attributeDefinitions) {
    throw new ProvisioningError(
      `AttributeDefinitions is required for DynamoDB table ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  try {
    // Stays inside the try so the catch wraps the refusal in ProvisioningError.
    const billingMode = requireConfigString(
      properties['BillingMode'],
      'PROVISIONED',
      'AWS::DynamoDB::Table BillingMode',
      replayWarn(this.logger, context)
    );

    // Refuse before CreateTable, except on state replay (state is uneditable). Keep the index name
    // out of the thrown text.
    if (context?.replayingState !== true) {
      const [refusal] = contributorInsightsRefusals(
        properties['ContributorInsightsSpecification'],
        properties['GlobalSecondaryIndexes']
      );
      if (refusal !== undefined) {
        throw new Error(`${refusal}. Fix the template value`);
      }
      const [streamRefusal] = streamMemberRefusals(properties['StreamSpecification']);
      if (streamRefusal !== undefined) {
        throw new Error(`${streamRefusal}. Fix the template value`);
      }
      const pitrRefusal = pointInTimeRecoveryRefusal(
        properties['PointInTimeRecoverySpecification']
      );
      if (pitrRefusal !== undefined) {
        throw new Error(`${pitrRefusal}. Fix the template value`);
      }
      const ceilingRefusal = onDemandCeilingRefusal(properties, undefined, logicalId);
      if (ceilingRefusal !== undefined) {
        throw new Error(`${ceilingRefusal}. Nothing was applied; fix the template value`);
      }
    }

    // cfn-verdict: ddb-table-ttl-enable-without-name-create (dated in scripts/cfn-verdicts.ts, #8006)
    const ttlCreateRefusal = ttlEnableWithoutNameRefusal(
      properties['TimeToLiveSpecification'],
      `AWS::DynamoDB::Table ${logicalId} TimeToLiveSpecification`
    );
    if (ttlCreateRefusal !== undefined) {
      if (context?.replayingState !== true) {
        throw new ProvisioningError(
          `${maskSecrets(ttlCreateRefusal)}. Nothing was created; fix the template value`,
          resourceType,
          logicalId
        );
      }
      this.logger.warn(
        maskSecrets(`${ttlCreateRefusal}. The table is created without TimeToLive.`)
      );
    }
    // On an unusable SSESpecification a state replay warns and uses the AWS owned key, unless the
    // record names SSEType or KMSMasterKeyId: then it refuses.
    const sseCreateRefusal = sseSpecificationRefusal(properties['SSESpecification'], logicalId);
    if (sseCreateRefusal !== undefined && context?.replayingState !== true) {
      throw new ProvisioningError(
        `${maskSecrets(sseCreateRefusal)}. Nothing was created; fix the template value`,
        resourceType,
        logicalId
      );
    }
    const recordedSse = properties['SSESpecification'];
    if (
      sseCreateRefusal !== undefined &&
      recordedSse !== null &&
      typeof recordedSse === 'object' &&
      ((recordedSse as Record<string, unknown>)['SSEType'] !== undefined ||
        (recordedSse as Record<string, unknown>)['KMSMasterKeyId'] !== undefined)
    ) {
      throw new ProvisioningError(
        `${maskSecrets(sseCreateRefusal)}, and the record names a key, so the table was not ` +
          `created on the AWS owned key in its place. Nothing was created`,
        resourceType,
        logicalId
      );
    }

    if (properties['DeletionProtectionEnabled'] !== undefined) {
      const protectionRefusal = deletionProtectionRefusal(
        properties['DeletionProtectionEnabled'],
        logicalId
      );
      if (protectionRefusal !== undefined) {
        throw new ProvisioningError(
          `${maskSecrets(protectionRefusal)}. Nothing was created; fix the template value`,
          resourceType,
          logicalId
        );
      }
    }
    return {
      desiredTags,
      tableName,
      keySchema,
      attributeDefinitions,
      billingMode,
      sseCreateRefusal,
    };
  } catch (error) {
    throw wrapTableCreateError(this, maskSecrets, error, logicalId, resourceType, tableName);
  }
}

export async function create(
  this: DynamoDBTableProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  properties = withoutRefusedEmptyLists(resourceType, properties, 'create');
  const maskSecrets: SecretMasker = context?.maskSecrets ?? ((text) => text);
  // Log through these masked sinks: property values such as tableName can be secrets.
  const warn = (message: string): void => this.logger.warn(maskSecrets(message));
  const debug = (message: string): void => this.logger.debug(maskSecrets(message));
  this.logger.debug(`Creating DynamoDB table ${logicalId}`);
  const { desiredTags, tableName, keySchema, attributeDefinitions, billingMode, sseCreateRefusal } =
    createPreflight.call(this, logicalId, resourceType, properties, context);

  let tableCreated = false;
  let createdTableId: string | undefined;

  try {
    const createParams: CreateTableCommandInput = {
      TableName: tableName,
      KeySchema: keySchema,
      AttributeDefinitions: attributeDefinitions,
      BillingMode: billingMode as 'PROVISIONED' | 'PAY_PER_REQUEST',
    };

    // cfn-verdict: ddb-table-integer-grammar-create (dated in scripts/cfn-verdicts.ts, #8006)
    if (billingMode === 'PROVISIONED') {
      const pt = properties['ProvisionedThroughput'] as Record<string, unknown> | undefined;
      const onUnusable = (member: string, raw: unknown): void =>
        this.warnUnusableProvisionedCapacity(
          `AWS::DynamoDB::Table ${logicalId}`,
          member,
          raw,
          maskSecrets
        );
      createParams.ProvisionedThroughput = {
        ReadCapacityUnits: tableCapacityForSend(pt, 'ReadCapacityUnits', onUnusable),
        WriteCapacityUnits: tableCapacityForSend(pt, 'WriteCapacityUnits', onUnusable),
      };
    }

    // cfn-verdict: ddb-table-integer-grammar-create (dated in scripts/cfn-verdicts.ts, #8006)
    if (properties['OnDemandThroughput']) {
      createParams.OnDemandThroughput = this.coerceOnDemandCeilingsForSend(
        `AWS::DynamoDB::Table ${logicalId}`,
        properties['OnDemandThroughput'],
        maskSecrets
      );
    }

    const createWarmThroughput = this.coerceWarmThroughputForSend(
      `AWS::DynamoDB::Table ${logicalId}`,
      properties['WarmThroughput'],
      maskSecrets
    );
    if (createWarmThroughput) {
      createParams.WarmThroughput = createWarmThroughput;
    } else {
      this.warnRefusedWarmThroughput(
        `AWS::DynamoDB::Table ${logicalId}`,
        properties['WarmThroughput'],
        maskSecrets
      );
    }

    // Rebuild the block: the SDK's StreamSpecification has no ResourcePolicy or Tags.
    if (properties['StreamSpecification']) {
      const streamSpec = properties['StreamSpecification'] as Record<string, unknown>;
      createParams.StreamSpecification = {
        StreamEnabled: true,
        StreamViewType: streamSpec['StreamViewType'] as string,
      } as StreamSpecification;
    }

    // cfn-verdict: ddb-table-integer-grammar-create (dated in scripts/cfn-verdicts.ts, #8006)
    if (properties['GlobalSecondaryIndexes']) {
      const declaredGsis = properties['GlobalSecondaryIndexes'];
      createParams.GlobalSecondaryIndexes = Array.isArray(declaredGsis)
        ? (declaredGsis as GlobalSecondaryIndex[]).map((entry) =>
            this.coerceIndexThroughputForCreate(
              logicalId,
              stripIndexContributorInsights(entry),
              maskSecrets
            )
          )
        : (declaredGsis as GlobalSecondaryIndex[]);
    }

    const createVectorIndexes = vectorIndexesForCreate(properties['VectorIndexes']);
    if (createVectorIndexes !== undefined) createParams.VectorIndexes = createVectorIndexes;

    if (properties['LocalSecondaryIndexes']) {
      createParams.LocalSecondaryIndexes = properties[
        'LocalSecondaryIndexes'
      ] as LocalSecondaryIndex[];
    }

    // CFn says SSEEnabled but the SDK field is Enabled; the CFn shape is silently ignored.
    if (sseCreateRefusal !== undefined) {
      warn(`${sseCreateRefusal}, so the table is created on the AWS owned key`);
    }
    const mappedSse =
      sseCreateRefusal === undefined
        ? mapSSESpecification(properties['SSESpecification'])
        : undefined;
    // DynamoDB refuses a key without SSEType. Only a replay adds KMS; a template create must fail
    // as in CloudFormation.
    // cfn-verdict: ddb-table-sse-key-without-type-create (dated in scripts/cfn-verdicts.ts, #8006)
    const sse =
      context?.replayingState === true &&
      mappedSse?.Enabled === true &&
      mappedSse.KMSMasterKeyId !== undefined &&
      mappedSse.SSEType === undefined
        ? { ...mappedSse, SSEType: 'KMS' as const }
        : mappedSse;
    if (sse && Object.keys(sse).length > 0) {
      createParams.SSESpecification = sse;
    }

    if (properties['Tags']) {
      createParams.Tags = desiredTags.map((t): Tag => ({ Key: t.Key, Value: t.Value }));
    }

    if (properties['DeletionProtectionEnabled'] !== undefined) {
      createParams.DeletionProtectionEnabled = coerceCfnBoolean(
        properties['DeletionProtectionEnabled']
      );
    }

    if (properties['TableClass']) {
      createParams.TableClass = properties['TableClass'] as
        | 'STANDARD'
        | 'STANDARD_INFREQUENT_ACCESS';
    }

    const createResourcePolicyDoc = this.extractResourcePolicyDocument(
      properties['ResourcePolicy']
    );
    if (createResourcePolicyDoc !== undefined) {
      createParams.ResourcePolicy = createResourcePolicyDoc;
    }

    const createOut = await (
      await this.getCreateClient()
    ).send(new CreateTableCommand(createParams));
    tableCreated = true;
    createdTableId = createOut?.TableDescription?.TableId;
    // Report before the ACTIVE wait.
    reportCreatedResource(logicalId, resourceType, tableName, createdTableId);

    debug(`CreateTable initiated for ${tableName}, waiting for ACTIVE status`);

    const tableInfo = await timePhase(
      'provider waits',
      'DynamoDB table: wait for ACTIVE',
      () => this.waitForTableActive(tableName, maskSecrets),
      logicalId
    );
    // A vector index created with the table can still be building when the table reads ACTIVE.
    if (createVectorIndexes !== undefined) {
      await timePhase(
        'provider waits',
        'DynamoDB table: wait for vector indexes',
        () =>
          this.waitForTableAndIndexesActive(tableName, undefined, {
            after: 'CreateTable',
            maskSecrets,
          }),
        logicalId
      );
    }

    // AWS rejects PITR and TTL calls while the table is CREATING.
    await this.applyPointInTimeRecovery(
      tableName,
      properties['PointInTimeRecoverySpecification'],
      undefined,
      maskSecrets
    );
    await this.applyTimeToLive(
      tableName,
      properties['TimeToLiveSpecification'],
      undefined,
      'create',
      { logicalId, resourceType, maskSecrets }
    );

    await this.applyKinesisStreamingDestination(
      tableName,
      properties['KinesisStreamSpecification'],
      undefined,
      maskSecrets
    );
    await this.applyContributorInsights(
      tableName,
      properties['ContributorInsightsSpecification'],
      undefined,
      maskSecrets
    );
    await this.applyIndexContributorInsights(
      tableName,
      properties['GlobalSecondaryIndexes'],
      undefined,
      maskSecrets
    );
    await this.applyStreamMembers(
      logicalId,
      resourceType,
      tableName,
      tableInfo.streamArn,
      properties['StreamSpecification'],
      undefined,
      true,
      maskSecrets
    );

    debug(`Successfully created DynamoDB table ${logicalId}: ${tableName}`);

    return {
      physicalId: tableName,
      attributes: {
        Arn: tableInfo.tableArn,
        TableId: tableInfo.tableId,
        StreamArn: tableInfo.streamArn,
        TableName: tableName,
      },
    };
  } catch (error) {
    let tableLeftBehind = false;
    if (tableCreated) {
      try {
        await continueAfterDeadline(() =>
          this.rollBackCreatedTable(logicalId, tableName, maskSecrets, createdTableId)
        );
        retractCreatedResource(logicalId, resourceType, tableName);
        debug(`Rolled back partially-created DynamoDB table ${tableName}`);
      } catch (cleanupError) {
        tableLeftBehind = true;
        // AWS's error text can name the caller's role ARN: debug only.
        const cleanupFailure = describeAwsFailure(cleanupError);
        const cleanupHead = `Failed to roll back partially-created DynamoDB table ${tableName}: `;
        if (cleanupFailure.redacted) debug(`${cleanupHead}${cleanupFailure.detail}`);
        warn(
          `${cleanupHead}${cleanupFailure.redacted ? cleanupFailure.summary : cleanupFailure.detail}`
        );
      }
      markAuxiliaryFailure(error, logicalId);
    }
    const thrown = wrapTableCreateError(
      this,
      maskSecrets,
      error,
      logicalId,
      resourceType,
      tableName
    );
    if (tableLeftBehind) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, tableName, createdTableId);
    }
    throw thrown;
  }
}

/**
 * Bounded by the enclosing deadline, which does not cancel: with no time left, do not retry behind
 * a failed run.
 */
export async function rollBackCreatedTable(
  this: DynamoDBTableProvider,
  logicalId: string,
  tableName: string,
  maskSecrets: SecretMasker,
  createdTableId: string | undefined
): Promise<void> {
  const logger = maskedLogger(this.logger, maskSecrets, tableName);
  const allowanceMs = Math.min(
    resolveDynamoDbDeleteBudgetMs('AWS::DynamoDB::Table'),
    enclosingDeadlineRemainingMs() - DYNAMODB_DELETE_DEADLINE_MARGIN_MS
  );
  const budget =
    allowanceMs > 0
      ? new ElapsedBudget(allowanceMs, resolveDynamoDbDeleteBudgetClock())
      : undefined;
  await deleteTableWithIndexBusyRetry({
    logicalId,
    physicalId: tableName,
    typeLabel: 'table',
    indexNoun: TABLE_INDEX_NOUN,
    maxRetries: TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
    logger,
    deleteTable: async () => {
      await acceptResentTableDelete(() =>
        this.dynamoDBClient.send(new DeleteTableCommand({ TableName: tableName }))
      );
    },
    reArm: () => {
      const wait = beginDeleteWait(
        VECTOR_INDEX_BUSY_REARM_MAX_ATTEMPTS,
        budget,
        'AWS::DynamoDB::Table'
      );
      return waitForIndexesSettled({
        tableName,
        logicalId,
        logger,
        describeTable: () =>
          this.dynamoDBClient.send(new DescribeTableCommand({ TableName: tableName })),
        maxAttempts: wait.grantedPolls,
        budgetWait: wait,
        shortCapUnlessVectorBusy: DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS,
        proceedNote: DELETE_INDEX_WAIT_PROCEED_NOTE,
      });
    },
    confirmTagRetry: confirmTableForRetry(
      this.dynamoDBClient,
      tableName,
      logicalId,
      'AWS::DynamoDB::Table',
      createdTableId
    ),
    tagWaitRemainingMs: () => budget?.remainingMs() ?? 0,
    shouldKeepRetrying: () => budget !== undefined && !budget.isExhausted(),
    retryWarning: () =>
      `DynamoDB table ${logicalId}: AWS refused the DeleteTable rolling back the ` +
      `partially-created table ${tableName} because ${TABLE_INDEX_NOUN} is still being ` +
      `created, updated or deleted. Waiting for the indexes to settle and retrying (up to ` +
      `${TABLE_DELETE_INDEX_BUSY_MAX_RETRIES} retries in all, within ~` +
      `${Math.max(1, Math.round((budget?.totalMs ?? 0) / 60_000))} minutes).`,
    sleepSeam: deleteTableRetryDelays,
  });
}
