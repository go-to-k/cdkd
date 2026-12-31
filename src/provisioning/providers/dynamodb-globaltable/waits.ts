import { DescribeTableCommand, ResourceNotFoundException } from '@aws-sdk/client-dynamodb';
import { sdkWaitPolls } from '../../resource-timeout-registry.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { withRetry } from '../../../deployment/retry.js';
import { isInterruptedWaitError, startInterruptWatch } from '../../interrupt-watch.js';
import { isThrottlingError } from '../../../deployment/retryable-errors.js';
import {
  INDEX_SETTLE_POLL_INTERVAL_MS,
  hasTransitionalTableIndex,
  waitForIndexesSettled,
  maskedLogger,
} from '../../dynamodb-index-busy-delete.js';
import {
  AUTO_SCALING_TEARDOWN_MAX_RETRIES,
  autoScalingRetriesWithinDeleteBudget,
  beginDeleteWait,
  DYNAMODB_DELETE_POLL_COST_MS,
} from '../dynamodb-delete-budget.js';
import { ElapsedBudget } from '../../../utils/elapsed-budget.js';
import type { SecretMasker } from '../../../types/resource.js';
import {
  autoScalingRetryDelays,
  REPLICA_GONE_WAIT_ATTEMPTS,
  GLOBAL_TABLE_ACTIVE_WAIT_ATTEMPTS,
  TABLE_GONE_WAIT_ATTEMPTS,
} from './capacity.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';
import { readsStatusAgain, waitReads } from '../../status-read-again.js';

export async function waitForTableActive(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  logicalId: string,
  ownMaxAttempts = 120,
  maskSecrets: SecretMasker = (text) => text
): Promise<{
  tableArn: string | undefined;
  tableId: string | undefined;
  streamArn: string | undefined;
}> {
  const maxAttempts = sdkWaitPolls(
    'AWS::DynamoDB::GlobalTable',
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
      maskSecrets(
        `Table ${maskSecrets(tableName)} status: ${status} (attempt ${attempt}/${maxAttempts})`
      )
    );

    if (status === 'ACTIVE') {
      return {
        tableArn: response.Table?.TableArn,
        tableId: response.Table?.TableId,
        streamArn: response.Table?.LatestStreamArn,
      };
    }
    if (status !== 'CREATING' && status !== 'UPDATING') {
      throw new ProvisioningError(
        maskSecrets(
          `Unexpected table status while waiting for ACTIVE on ${maskSecrets(tableName)}: ${status}`
        ),
        'AWS::DynamoDB::GlobalTable',
        logicalId,
        tableName
      );
    }
    await deadlineSleep(1000);
  }
  throw new ProvisioningError(
    maskSecrets(
      `Table ${maskSecrets(tableName)} did not reach ACTIVE within ${maxAttempts}s${reads.note()}`
    ),
    'AWS::DynamoDB::GlobalTable',
    logicalId,
    tableName
  );
}

/**
 * An ACTIVE table can still have a transitioning index that blocks UpdateTable; table timeout
 * throws, index timeout only warns (backfill is slow).
 */
export async function waitForTableActiveAfterUpdate(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  logicalId: string,
  maxAttempts = GLOBAL_TABLE_ACTIVE_WAIT_ATTEMPTS,
  budget?: ElapsedBudget,
  maskSecrets: SecretMasker = (text) => text
): Promise<void> {
  const wait = beginDeleteWait(maxAttempts, budget, 'AWS::DynamoDB::GlobalTable');
  let tableReachedActive = false;
  const reads = waitReads(this.logger, `Table ${tableName}`, 'ends-on-interrupt', maskSecrets);
  while (wait.nextPoll()) {
    const response = await reads.next(() =>
      this.dynamoDBClient.send(new DescribeTableCommand({ TableName: tableName }))
    );
    if (response !== undefined) {
      tableReachedActive = response.Table?.TableStatus === 'ACTIVE';
      if (tableReachedActive && !hasTransitionalTableIndex(response.Table)) return;
    }
    await deadlineSleep(1000);
  }
  const budgetNote = wait.note();
  if (tableReachedActive) {
    this.logger.warn(
      maskSecrets(
        `Indexes on ${tableName} (${logicalId}) were still transitioning after ` +
          `${wait.pollsRun}s — a large index backfill can outlive this wait. Proceeding; ` +
          `AWS rejects the next call if it is still too early.${budgetNote}`
      )
    );
    return;
  }
  throw new ProvisioningError(
    maskSecrets(
      `Table ${tableName} did not reach ACTIVE within ${wait.pollsRun}s after UpdateTable${budgetNote}${reads.note()}`
    ),
    'AWS::DynamoDB::GlobalTable',
    logicalId,
    tableName
  );
}

export async function waitForIndexesActive(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  logicalId: string,
  opts?: {
    maxAttempts?: number;
    shortCapUnlessVectorBusy?: number;
    proceedNote?: string;
    budget?: ElapsedBudget;
    maskSecrets?: SecretMasker;
  }
): Promise<void> {
  const gateWait = beginDeleteWait(
    opts?.maxAttempts ?? 900,
    opts?.budget,
    'AWS::DynamoDB::GlobalTable'
  );
  await waitForIndexesSettled({
    tableName,
    logicalId,
    logger: maskedLogger(this.logger, opts?.maskSecrets, tableName),
    describeTable: () =>
      this.dynamoDBClient.send(new DescribeTableCommand({ TableName: tableName })),
    maxAttempts: gateWait.grantedPolls,
    ...(opts?.shortCapUnlessVectorBusy !== undefined && {
      shortCapUnlessVectorBusy: opts.shortCapUnlessVectorBusy,
    }),
    budgetWait: gateWait,
    proceedNote:
      opts?.proceedNote ??
      `auto-scaling registration for a still-building index may have been skipped. The ` +
        `next deploy re-asserts it.`,
  });
}

export async function waitForReplicaActive(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  region: string,
  logicalId: string,
  ownMaxAttempts = 600,
  maskSecrets: SecretMasker = (text) => text
): Promise<void> {
  const maxAttempts = sdkWaitPolls(
    'AWS::DynamoDB::GlobalTable',
    ownMaxAttempts,
    DYNAMODB_DELETE_POLL_COST_MS
  );
  const reads = waitReads(
    this.logger,
    `Replica ${region} of ${tableName}`,
    'ends-on-interrupt',
    maskSecrets
  );
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const response = await reads.next(() =>
      this.dynamoDBClient.send(new DescribeTableCommand({ TableName: tableName }))
    );
    const replica = response?.Table?.Replicas?.find((r) => r.RegionName === region);
    if (replica?.ReplicaStatus === 'ACTIVE') return;
    this.logger.debug(
      maskSecrets(
        `Replica ${region} status: ${replica?.ReplicaStatus} (attempt ${attempt}/${maxAttempts})`
      )
    );
    await deadlineSleep(1000);
  }
  throw new ProvisioningError(
    maskSecrets(
      `Replica ${region} for table ${maskSecrets(tableName)} did not reach ACTIVE within ${maxAttempts}s${reads.note()}`
    ),
    'AWS::DynamoDB::GlobalTable',
    logicalId,
    tableName
  );
}

export async function waitForReplicaGone(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  region: string,
  logicalId: string,
  maxAttempts = REPLICA_GONE_WAIT_ATTEMPTS,
  budget?: ElapsedBudget,
  maskSecrets: SecretMasker = (text) => text
): Promise<void> {
  const wait = beginDeleteWait(maxAttempts, budget, 'AWS::DynamoDB::GlobalTable');
  const watch = startInterruptWatch(
    maskSecrets(`DynamoDB replica ${region} teardown on ${maskSecrets(tableName)}`)
  );
  try {
    while (wait.nextPoll()) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      try {
        const response = await this.dynamoDBClient.send(
          new DescribeTableCommand({ TableName: tableName })
        );
        // Check witness regions too: DeleteTable waits on a witness as on a replica, and no region
        // is both.
        const replica =
          response.Table?.Replicas?.find((r) => r.RegionName === region) ??
          response.Table?.GlobalTableWitnesses?.find((w) => w.RegionName === region);
        if (!replica) return;
      } catch (err) {
        if (err instanceof ResourceNotFoundException) return;
        if (!readsStatusAgain(err, this.logger, `DynamoDB GlobalTable ${logicalId}`)) throw err;
      }
      await deadlineSleep(INDEX_SETTLE_POLL_INTERVAL_MS);
    }
  } finally {
    watch.dispose();
  }
  throw new ProvisioningError(
    maskSecrets(
      `Replica or witness ${region} for table ${maskSecrets(tableName)} did not disappear within ` +
        `${wait.pollsRun}s${wait.note()}`
    ),
    'AWS::DynamoDB::GlobalTable',
    logicalId,
    tableName
  );
}

/** One read, not a poll: DELETING is already past the point of return and can last minutes. */
export async function readReplicaTableRetired(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  region: string,
  budget: ElapsedBudget | undefined,
  watch: ReturnType<typeof startInterruptWatch>
): Promise<true | { reason: string; awsDetail?: string }> {
  try {
    const response = await withRetry(
      () => this.getRegionalClient(region).send(new DescribeTableCommand({ TableName: tableName })),
      `${tableName} in ${region}`,
      {
        stopAtResourceDeadline: true,
        isRetryable: (_message, error) => isThrottlingError(error),
        maxRetries: autoScalingRetriesWithinDeleteBudget(budget, AUTO_SCALING_TEARDOWN_MAX_RETRIES),
        isInterrupted: watch.isInterrupted,
        onInterrupted: watch.onInterrupted,
        ...(autoScalingRetryDelays.sleep ? { sleep: autoScalingRetryDelays.sleep } : {}),
      }
    );
    const status = response.Table?.TableStatus;
    if (status === 'DELETING') return true;
    return { reason: `the table there still reads ${status ?? 'no status'}` };
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return true;
    if (isInterruptedWaitError(err)) throw err;
    const failure = describeAwsFailure(err);
    return {
      reason: `reading the table there failed (${failure.summary})`,
      awsDetail: failure.detail,
    };
  }
}

export async function waitForTableGone(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  logicalId: string,
  maxAttempts = TABLE_GONE_WAIT_ATTEMPTS,
  budget?: ElapsedBudget,
  mask: SecretMasker = (text) => text
): Promise<void> {
  const shownName = mask(tableName);
  const wait = beginDeleteWait(maxAttempts, budget, 'AWS::DynamoDB::GlobalTable');
  // Returns rather than throws on interrupt: AWS already accepted DeleteTable.
  const watch = startInterruptWatch(mask(`DynamoDB table ${shownName} deletion wait`));
  try {
    while (wait.nextPoll()) {
      if (watch.isInterrupted()) {
        this.logger.warn(
          mask(
            `DynamoDB GlobalTable ${logicalId}: interrupted while waiting for ${shownName} to ` +
              `disappear. AWS ACCEPTED the DeleteTable and will finish it; cdkd stopped watching.`
          )
        );
        return;
      }
      try {
        await this.dynamoDBClient.send(new DescribeTableCommand({ TableName: tableName }));
      } catch (err) {
        if (err instanceof ResourceNotFoundException) return;
        if (!readsStatusAgain(err, this.logger, `DynamoDB GlobalTable ${logicalId}`)) throw err;
      }
      await deadlineSleep(INDEX_SETTLE_POLL_INTERVAL_MS);
    }
  } finally {
    watch.dispose();
  }
  // A cut-short wait only warns, since DeleteTable is already accepted; a fully performed wait
  // still throws.
  if (wait.cutShort) {
    this.logger.warn(
      mask(
        `DynamoDB GlobalTable ${logicalId}: DeleteTable on ${shownName} was ACCEPTED by AWS but ` +
          `cdkd stopped waiting for the table to disappear` +
          `${wait.note()} The delete completes on AWS's side; a later ` +
          `describe (or a re-run of this destroy) sees it gone.`
      )
    );
    return;
  }
  throw new ProvisioningError(
    mask(`Table ${shownName} did not disappear within ${wait.pollsRun}s${wait.note()}`),
    'AWS::DynamoDB::GlobalTable',
    logicalId,
    tableName
  );
}
