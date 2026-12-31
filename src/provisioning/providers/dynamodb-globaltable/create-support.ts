import { confirmTableForRetry } from '../../dynamodb-retry-identity.js';
import {
  DeleteTableCommand,
  DescribeTableCommand,
  UpdateTableCommand,
  type AttributeDefinition,
  type UpdateTableCommandInput,
} from '@aws-sdk/client-dynamodb';
import {
  WARM_THROUGHPUT_MEMBERS,
  isWarmThroughputDecrease,
  type WarmThroughputSpec,
} from '../../dynamodb-warm-throughput.js';
import { vectorIndexesSettled, type VectorIndexPlan } from '../../dynamodb-vector-indexes.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import {
  deadlineSleep,
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import {
  DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS,
  GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
  DELETE_INDEX_WAIT_PROCEED_NOTE,
  TABLE_INDEX_NOUN,
  VECTOR_INDEX_BUSY_REARM_MAX_ATTEMPTS,
  acceptResentTableDelete,
  deleteTableWithIndexBusyRetry,
  maskedLogger,
} from '../../dynamodb-index-busy-delete.js';
import {
  DYNAMODB_DELETE_DEADLINE_MARGIN_MS,
  resolveDynamoDbDeleteBudgetClock,
  resolveDynamoDbDeleteBudgetMs,
} from '../dynamodb-delete-budget.js';
import { ElapsedBudget } from '../../../utils/elapsed-budget.js';
import type { SecretMasker } from '../../../types/resource.js';
import { markAttemptedItems, markUnsettled } from './projection.js';
import { VECTOR_INDEX_SETTLE_ATTEMPTS, deleteTableRetryDelays } from './capacity.js';
import type { ThroughputDiagnostic } from './throughput.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { waitReads } from '../../status-read-again.js';

/** The per-resource deadline does not cancel, so retries are bounded by what it has left. */
export async function rollBackCreatedTable(
  this: DynamoDBGlobalTableProvider,
  logicalId: string,
  tableName: string,
  maskSecrets: SecretMasker,
  createdTableId: string | undefined,
  vector: boolean
): Promise<void> {
  const logger = maskedLogger(this.logger, maskSecrets, tableName);
  const allowanceMs = Math.min(
    resolveDynamoDbDeleteBudgetMs('AWS::DynamoDB::GlobalTable'),
    enclosingDeadlineRemainingMs() - DYNAMODB_DELETE_DEADLINE_MARGIN_MS
  );
  const budget =
    allowanceMs > 0
      ? new ElapsedBudget(allowanceMs, resolveDynamoDbDeleteBudgetClock())
      : undefined;
  await deleteTableWithIndexBusyRetry({
    logicalId,
    physicalId: tableName,
    typeLabel: 'GlobalTable',
    indexNoun: TABLE_INDEX_NOUN,
    maxRetries: vector ? GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES : 0,
    logger,
    deleteTable: async () => {
      await acceptResentTableDelete(() =>
        this.dynamoDBClient.send(new DeleteTableCommand({ TableName: tableName }))
      );
    },
    reArm: () =>
      this.waitForIndexesActive(tableName, logicalId, {
        maxAttempts: VECTOR_INDEX_BUSY_REARM_MAX_ATTEMPTS,
        shortCapUnlessVectorBusy: DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS,
        proceedNote: DELETE_INDEX_WAIT_PROCEED_NOTE,
        ...(budget !== undefined && { budget }),
        maskSecrets,
      }),
    confirmTagRetry: confirmTableForRetry(
      this.dynamoDBClient,
      tableName,
      logicalId,
      'AWS::DynamoDB::GlobalTable',
      createdTableId
    ),
    tagWaitRemainingMs: () => budget?.remainingMs() ?? 0,
    shouldKeepRetrying: () => budget !== undefined && !budget.isExhausted(),
    retryWarning: () =>
      `DynamoDB GlobalTable ${logicalId}: AWS refused the DeleteTable rolling back the ` +
      `partially-created table ${tableName} because ${TABLE_INDEX_NOUN} is still being ` +
      `created, updated or deleted. Waiting for the indexes to settle and retrying (up to ` +
      `${GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES} retries in all, within ~` +
      `${Math.max(1, Math.round((budget?.totalMs ?? 0) / 60_000))} minutes).`,
    sleepSeam: deleteTableRetryDelays,
  });
}

export function reportThroughputDiagnostics(
  this: DynamoDBGlobalTableProvider,
  diagnostics: readonly ThroughputDiagnostic[],
  logicalId: string,
  physicalId: string,
  maskSecrets: SecretMasker = (text) => text
): void {
  const warn = (message: string): void => this.logger.warn(maskSecrets(message));
  const seen = new Set<string>();
  for (const diagnostic of diagnostics) {
    const scope = diagnostic.indexName
      ? `GSI '${maskSecrets(diagnostic.indexName)}' on ${physicalId}`
      : physicalId;
    const line = `DynamoDB GlobalTable ${logicalId}: ${scope}: ${diagnostic.message}`;
    if (seen.has(line)) continue;
    seen.add(line);
    warn(line);
  }
}

/** A decrease is dropped with a warning, not thrown: AWS can grow the value on its own. */
export function warmThroughputForSend(
  this: DynamoDBGlobalTableProvider,
  indexName: string,
  desired: WarmThroughputSpec | undefined,
  liveWarmByIndexName: ReadonlyMap<string, WarmThroughputSpec>,
  logicalId: string,
  physicalId: string,
  maskSecrets: SecretMasker = (text) => text
): WarmThroughputSpec | undefined {
  const warn = (message: string): void => this.logger.warn(maskSecrets(message));
  if (!desired) return undefined;
  const live = liveWarmByIndexName.get(indexName);
  if (!isWarmThroughputDecrease(desired, live)) return desired;
  const format = (spec: WarmThroughputSpec | undefined): string =>
    WARM_THROUGHPUT_MEMBERS.filter((m) => spec?.[m] !== undefined)
      .map((m) => `${m}=${spec?.[m]}`)
      .join(', ');
  warn(
    `DynamoDB GlobalTable ${logicalId}: GSI '${maskSecrets(indexName)}' on ${physicalId}: ` +
      `WarmThroughput was NOT sent — the template asks for ${format(desired)} while AWS ` +
      `reports ${format(live)}, and DynamoDB rejects a decrease ` +
      `("decreasing WarmThroughput is not supported"). Warm throughput only rises with a ` +
      `table's traffic, so a template below the live value can never be applied; raise it ` +
      `to at least the live value, or remove it. Every other change to this index is ` +
      `applied normally.`
  );
  return undefined;
}

export function tableWarmThroughputForSend(
  this: DynamoDBGlobalTableProvider,
  desired: WarmThroughputSpec | undefined,
  live: WarmThroughputSpec | undefined,
  logicalId: string,
  physicalId: string,
  maskSecrets: SecretMasker
): WarmThroughputSpec | undefined {
  if (!desired) return undefined;
  const declared = WARM_THROUGHPUT_MEMBERS.filter((m) => desired[m] !== undefined);
  if (declared.every((m) => desired[m] === live?.[m])) return undefined;
  if (!isWarmThroughputDecrease(desired, live)) return desired;
  const format = (spec: WarmThroughputSpec | undefined): string =>
    declared.map((m) => `${m}=${spec?.[m]}`).join(', ');
  this.logger.warn(
    maskSecrets(
      `DynamoDB GlobalTable ${logicalId}: table ${maskSecrets(physicalId)}: WarmThroughput was NOT sent — ` +
        `the template asks for ${format(desired)} while AWS reports ${format(live)}, and ` +
        `DynamoDB rejects a decrease. Raise it to at least the live value, or remove it. ` +
        `Every other change to this table is applied normally.`
    )
  );
  return undefined;
}

/**
 * AWS takes one vector index add or remove per UpdateTable; replicas follow the deploy region's
 * table.
 */
export async function applyVectorIndexUpdates(
  this: DynamoDBGlobalTableProvider,
  physicalId: string,
  logicalId: string,
  plan: VectorIndexPlan,
  desiredAttributeDefinitions: AttributeDefinition[] | undefined,
  maskSecrets: SecretMasker
): Promise<void> {
  const scope = (name: unknown): string =>
    `vector index ${typeof name === 'string' ? maskSecrets(name) : '<unnamed>'} on DynamoDB ` +
    `GlobalTable ${maskSecrets(physicalId)}`;
  for (const name of plan.alreadyGone) {
    this.logger.debug(maskSecrets(`${scope(name)} is recorded but not live; skipping its Delete`));
  }
  for (const name of plan.adopted) {
    this.logger.warn(
      maskSecrets(
        `${scope(name)} already exists in AWS with the declared definition but is absent ` +
          `from cdkd's recorded previous state, so its Create is being skipped. This usually ` +
          `means an earlier deploy created the index and then failed before state was written.`
      )
    );
  }
  if (plan.ops.length === 0) return;
  await this.waitForVectorIndexesSettled(physicalId, logicalId, maskSecrets);
  markUnsettled('VectorIndexes');
  for (const op of plan.ops) {
    throwIfDeadlineExpired();
    const input: UpdateTableCommandInput = { TableName: physicalId, VectorIndexUpdates: [op] };
    if (op.Create && desiredAttributeDefinitions) {
      input.AttributeDefinitions = desiredAttributeDefinitions;
    }
    throwIfDeadlineExpired();
    await this.dynamoDBClient.send(new UpdateTableCommand(input));
    if (op.Create?.IndexName !== undefined) {
      markAttemptedItems('VectorIndexes', [op.Create.IndexName]);
    }
    await this.waitForVectorIndexesSettled(physicalId, logicalId, maskSecrets);
    this.logger.debug(
      maskSecrets(
        `${op.Create ? 'created' : 'deleted'} ` +
          scope(op.Create?.IndexName ?? op.Delete?.IndexName)
      )
    );
  }
}

export async function waitForVectorIndexesSettled(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  logicalId: string,
  maskSecrets: SecretMasker
): Promise<void> {
  const watch = startInterruptWatch(
    maskSecrets(`DynamoDB vector indexes on ${maskSecrets(tableName)}`)
  );
  const reads = waitReads(this.logger, `Table ${tableName}`, 'ends-on-interrupt', maskSecrets);
  try {
    for (let attempt = 1; attempt <= VECTOR_INDEX_SETTLE_ATTEMPTS; attempt++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      const table = (
        await reads.next(() =>
          this.dynamoDBClient.send(new DescribeTableCommand({ TableName: tableName }))
        )
      )?.Table;
      if (table?.TableStatus === 'ACTIVE' && vectorIndexesSettled(table.VectorIndexes)) return;
      await deadlineSleep(1000);
    }
  } finally {
    watch.dispose();
  }
  throw new Error(
    maskSecrets(
      `DynamoDB GlobalTable ${logicalId}: table ${maskSecrets(tableName)} and its vector ` +
        `indexes did not settle within ${VECTOR_INDEX_SETTLE_ATTEMPTS} polls${reads.note()}`
    )
  );
}
