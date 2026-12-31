import { DescribeTableCommand, type TableDescription } from '@aws-sdk/client-dynamodb';
import { sdkWaitPolls } from '../../resource-timeout-registry.js';
import {
  hasUpdatingTableIndex,
  INDEX_SETTLE_POLL_INTERVAL_MS,
} from '../../dynamodb-index-busy-delete.js';
import { beginDeleteWait, DYNAMODB_DELETE_POLL_COST_MS } from '../dynamodb-delete-budget.js';
import { ElapsedBudget } from '../../../utils/elapsed-budget.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  deadlineSleep,
  enclosingDeadlineRemainingMs,
  sleepWithinDeadline,
} from '../../../deployment/resource-deadline.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { SecretMasker } from '../../../types/resource.js';
import { vectorIndexesSettled } from '../../dynamodb-vector-indexes.js';
import type { DynamoDBTableProvider } from '../dynamodb-table-provider.js';
import {
  KINESIS_DESTINATION_SETTLE_POLLS,
  KINESIS_DESTINATION_SETTLE_POLL_MS,
  TABLE_ACTIVE_WAIT_ATTEMPTS,
} from './table-helpers.js';
import { waitReads } from '../../status-read-again.js';

export async function waitForTableActive(
  this: DynamoDBTableProvider,
  tableName: string,
  maskSecrets: SecretMasker,
  ownMaxAttempts = 60
): Promise<{
  tableArn: string | undefined;
  tableId: string | undefined;
  streamArn: string | undefined;
}> {
  const maxAttempts = sdkWaitPolls(
    'AWS::DynamoDB::Table',
    ownMaxAttempts,
    DYNAMODB_DELETE_POLL_COST_MS
  );
  const reads = waitReads(this.logger, `Table ${tableName}`, 'ends-on-interrupt', maskSecrets);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const response = await reads.next(() =>
      this.dynamoDBClient.send(new DescribeTableCommand({ TableName: tableName }))
    );
    if (response === undefined) {
      await deadlineSleep(1000);
      continue;
    }

    const status = response.Table?.TableStatus;
    this.logger.debug(
      maskSecrets(`Table ${tableName} status: ${status} (attempt ${attempt}/${maxAttempts})`)
    );

    if (status === 'ACTIVE') {
      return {
        tableArn: response.Table?.TableArn,
        tableId: response.Table?.TableId,
        streamArn: response.Table?.LatestStreamArn,
      };
    }

    if (status !== 'CREATING') {
      throw new Error(`Unexpected table status: ${status}`);
    }

    await deadlineSleep(1000);
  }

  throw new Error(
    `Table ${tableName} did not reach ACTIVE status within ${maxAttempts} seconds${reads.note()}`
  );
}

export async function waitForTableActiveAfterUpdate(
  this: DynamoDBTableProvider,
  tableName: string,
  maskSecrets: SecretMasker,
  maxAttempts = TABLE_ACTIVE_WAIT_ATTEMPTS,
  budget?: ElapsedBudget
): Promise<void> {
  const wait = beginDeleteWait(maxAttempts, budget, 'AWS::DynamoDB::Table');
  let tableReachedActive = false;
  const reads = waitReads(this.logger, `Table ${tableName}`, 'ends-on-interrupt', maskSecrets);
  while (wait.nextPoll()) {
    const response = await reads.next(() =>
      this.dynamoDBClient.send(new DescribeTableCommand({ TableName: tableName }))
    );
    if (response !== undefined) {
      tableReachedActive = response.Table?.TableStatus === 'ACTIVE';
      if (
        tableReachedActive &&
        // The delete path passes a budget and waits for the indexes itself.
        (budget !== undefined || !hasUpdatingTableIndex(response.Table))
      ) {
        return;
      }
    }
    // Must use the shared poll interval: the delete path's deadline arithmetic is based on it.
    await deadlineSleep(INDEX_SETTLE_POLL_INTERVAL_MS);
  }
  if (tableReachedActive) {
    this.logger.warn(
      safeMsg`The table's indexes were still being updated after ${wait.pollsRun}s. Proceeding; AWS may refuse the next change to the table.`
    );
    return;
  }
  throw new Error(
    `Table ${maskSecrets(tableName)} did not reach ACTIVE status within ${wait.pollsRun} seconds after ` +
      `UpdateTable${wait.note()}${reads.note()}`
  );
}

/** The SSE key switch outlives ACTIVE, so also wait for SSEDescription to settle. */
export async function waitForTableSseSettled(
  this: DynamoDBTableProvider,
  tableName: string,
  maskSecrets: SecretMasker
): Promise<TableDescription | undefined> {
  const watch = startInterruptWatch(maskSecrets(`DynamoDB table ${tableName} switching keys`));
  const reads = waitReads(this.logger, `Table ${tableName}`, 'ends-on-interrupt', maskSecrets);
  let last: string | undefined;
  try {
    for (let poll = 1; poll <= KINESIS_DESTINATION_SETTLE_POLLS; poll++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      if (enclosingDeadlineRemainingMs() <= 0) {
        throw markNonRetryable(
          new Error(
            maskSecrets(
              `The resource timeout expired while waiting for DynamoDB table ${tableName} ` +
                `to finish its encryption change (last status: ${last ?? 'none read'})${reads.note()}`
            )
          )
        );
      }
      const response = await reads.next(() =>
        this.dynamoDBClient.send(new DescribeTableCommand({ TableName: tableName }))
      );
      const table = response?.Table;
      const sseStatus = table?.SSEDescription?.Status;
      if (response) last = `${table?.TableStatus ?? 'unknown'} / SSE ${sseStatus ?? 'absent'}`;
      if (
        table?.TableStatus === 'ACTIVE' &&
        sseStatus !== 'UPDATING' &&
        sseStatus !== 'ENABLING' &&
        sseStatus !== 'DISABLING'
      ) {
        return table;
      }
      if (poll === KINESIS_DESTINATION_SETTLE_POLLS) break;
      await sleepWithinDeadline(
        Math.max(0, Math.min(KINESIS_DESTINATION_SETTLE_POLL_MS, enclosingDeadlineRemainingMs()))
      );
    }
  } finally {
    watch.dispose();
  }
  throw new Error(
    maskSecrets(
      `DynamoDB table ${tableName} was still ${last ?? 'unread'} ` +
        `${(KINESIS_DESTINATION_SETTLE_POLLS * KINESIS_DESTINATION_SETTLE_POLL_MS) / 1000} ` +
        `seconds after its encryption change${reads.note()}`
    )
  );
}

/**
 * WarmThroughput.Status is deliberately ignored: it can stay UPDATING while AWS accepts further
 * index operations.
 */
export async function waitForTableAndIndexesActive(
  this: DynamoDBTableProvider,
  tableName: string,
  ownMaxAttempts = 1800,
  opts: { after?: string; maskSecrets?: SecretMasker } = {}
): Promise<void> {
  const maxAttempts = sdkWaitPolls(
    'AWS::DynamoDB::Table',
    ownMaxAttempts,
    DYNAMODB_DELETE_POLL_COST_MS
  );
  const m = maskerOrIdentity(opts.maskSecrets);
  const reads = waitReads(this.logger, `Table ${tableName}`, 'ends-on-interrupt', m);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const response = await reads.next(() =>
      this.dynamoDBClient.send(new DescribeTableCommand({ TableName: tableName }))
    );
    const table = response?.Table;
    const tableActive = table?.TableStatus === 'ACTIVE';
    const indexesActive = (table?.GlobalSecondaryIndexes ?? []).every(
      (gsi) => gsi.IndexStatus === 'ACTIVE'
    );
    if (tableActive && indexesActive && vectorIndexesSettled(table?.VectorIndexes)) {
      return;
    }
    await deadlineSleep(1000);
  }
  throw new Error(
    m(
      `Table ${m(tableName)} and its indexes did not reach ACTIVE within ${maxAttempts} ` +
        `seconds after ${opts.after ?? 'UpdateTable'}${reads.note()}`
    )
  );
}
