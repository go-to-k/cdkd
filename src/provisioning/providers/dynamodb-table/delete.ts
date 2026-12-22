import {
  DeleteTableCommand,
  DescribeTableCommand,
  type DescribeTableCommandOutput,
  UpdateTableCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-dynamodb';
import { halfTimeoutWaitCapMs, sdkWaitPolls } from '../../resource-timeout-registry.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { deniedIdentityReadRefusal } from '../../identity-read-denied.js';
import { markNotGone } from '../../not-gone.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import {
  DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS,
  VECTOR_INDEX_BUSY_REARM_MAX_ATTEMPTS,
  TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
  DELETE_INDEX_WAIT_PROCEED_NOTE,
  TABLE_INDEX_NOUN,
  deleteTableWithIndexBusyRetry,
  maskedLogger,
  waitForIndexesSettled,
} from '../../dynamodb-index-busy-delete.js';
import {
  deleteBudgetReuseWindowMs,
  type ProtectionCompensationOutcome,
  type ProtectionFlipRecord,
  beginDeleteWait,
  compensateRemovedDeletionProtection,
  deleteBudgetKey,
  isTerminalDeleteFailure,
  resolveDynamoDbDeleteBudgetClock,
  resolveDynamoDbDeleteBudgetMs,
  DYNAMODB_DELETE_POLL_COST_MS,
} from '../dynamodb-delete-budget.js';
import { confirmTableForRetry } from '../../dynamodb-retry-identity.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { waitForGoneAfterDelete } from '../../delete-gone-wait.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  isThrottlingError,
  isTransientServerError,
  markNonRetryable,
} from '../../../deployment/retryable-errors.js';
import {
  assertRecordedIdentity,
  recordedIdentityId,
  RecordedIdentityError,
} from '../../recorded-identity.js';
import type { DynamoDBTableProvider } from '../dynamodb-table-provider.js';
import {
  TABLE_ACTIVE_WAIT_ATTEMPTS,
  deleteTableRetryDelays,
  tableDeleteGoneWait,
  tableNameReleaseWait,
} from './table-helpers.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';

/** DeleteTable is async and the name stays taken until the table is gone. */
export async function waitForNameReleased(
  this: DynamoDBTableProvider,
  logicalId: string,
  physicalId: string,
  _resourceType: string,
  context: { isInterrupted: () => boolean; maskSecrets?: (text: string) => string }
): Promise<void> {
  const mask = context.maskSecrets ?? ((text: string) => text);
  this.logger.info(
    mask(`  Waiting for the deleted DynamoDB table ${physicalId} to release its name...`)
  );
  const maxPolls = sdkWaitPolls(
    'AWS::DynamoDB::Table',
    tableNameReleaseWait.maxPolls,
    DYNAMODB_DELETE_POLL_COST_MS
  );
  for (let poll = 0; poll < maxPolls; poll++) {
    if (context.isInterrupted()) return;
    try {
      await this.dynamoDBClient.send(new DescribeTableCommand({ TableName: physicalId }));
    } catch (error) {
      if (error instanceof ResourceNotFoundException) return;
      this.logger.debug(
        mask(
          `DynamoDB table ${logicalId}: name-release check failed: ${describeAwsFailure(error).detail}`
        )
      );
      if (!isThrottlingError(error) && !isTransientServerError(error)) return;
    }
    await deadlineSleep(tableNameReleaseWait.intervalMs);
  }
  this.logger.debug(
    mask(`DynamoDB table ${logicalId} (${physicalId}) still held its name after the wait`)
  );
}

/**
 * Wraps every exit so a terminal failure restores DeletionProtection this run turned off, unless
 * AWS already accepted the delete.
 */
export async function deleteResource(
  this: DynamoDBTableProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  // From the registry: a re-entered delete() must remember that an earlier attempt turned the
  // guard off.
  const flip: ProtectionFlipRecord = this.protectionFlips.acquire(
    deleteBudgetKey(physicalId, context?.expectedRegion),
    deleteBudgetReuseWindowMs('AWS::DynamoDB::Table'),
    resolveDynamoDbDeleteBudgetClock()
  );
  try {
    await this.deleteTableResource(logicalId, physicalId, resourceType, context, flip);
  } catch (error) {
    // Defaults to 'failed' so an unknown outcome retains the flip record.
    let outcome: ProtectionCompensationOutcome = 'failed';
    try {
      outcome = await compensateRemovedDeletionProtection({
        flip,
        error,
        logicalId,
        physicalId,
        typeLabel: 'table',
        logger: this.logger,
        mask: context?.maskSecrets,
        ...(context?.expectedRegion ? { region: context.expectedRegion } : {}),
        reEnable: async () => {
          await this.dynamoDBClient.send(
            new UpdateTableCommand({
              TableName: physicalId,
              DeletionProtectionEnabled: true,
            })
          );
        },
      });
    } catch {
      // A throwing logger must not replace the delete error; outcome stays 'failed'.
    }
    {
      // No re-entry follows a terminal failure, so drop the flip record, unless re-enabling failed
      // and is still owed.
      if (isTerminalDeleteFailure(error) && outcome !== 'failed') {
        this.protectionFlips.release(deleteBudgetKey(physicalId, context?.expectedRegion));
      }
    }
    throw error;
  }
}

export async function deleteTableResource(
  this: DynamoDBTableProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context: DeleteContext | undefined,
  flip: ProtectionFlipRecord
): Promise<void> {
  this.logger.debug(`Deleting DynamoDB table ${logicalId}: ${physicalId}`);

  // One time budget for every wait, acquired before the first call; a re-entry continues the same
  // clock.
  const loopLogger = maskedLogger(this.logger, context?.maskSecrets, physicalId);
  const budget = this.deleteBudgets.acquire(
    deleteBudgetKey(physicalId, context?.expectedRegion),
    resolveDynamoDbDeleteBudgetMs('AWS::DynamoDB::Table'),
    resolveDynamoDbDeleteBudgetClock(),
    deleteBudgetReuseWindowMs('AWS::DynamoDB::Table')
  );

  try {
    // The identity check must precede the protection flip and any delete.
    const identityRead = await readRecordedTableIdentity.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      context
    );

    let observedId = identityRead?.Table?.TableId ?? context?.failedCreateTableId;

    if (context?.removeProtection === true) {
      try {
        // Restore only a guard observed ON and turned off by this run; read AWS, not state, which
        // can be stale.
        let observedProtectionOn = false;
        try {
          const before =
            identityRead ??
            (await this.dynamoDBClient.send(new DescribeTableCommand({ TableName: physicalId })));
          observedId ??= before.Table?.TableId;
          observedProtectionOn = before.Table?.DeletionProtectionEnabled === true;
        } catch (observeError) {
          // Masked: the physical id can carry a secret, and AWS's error text quotes it.
          const mask = maskerOrIdentity(context?.maskSecrets);
          this.logger.debug(
            mask(
              safeMsg`Could not read DeletionProtectionEnabled on ${mask(physicalId)} before disabling it: ${mask(describeAwsFailure(observeError).detail)}`
            )
          );
        }
        await this.dynamoDBClient.send(
          new UpdateTableCommand({
            TableName: physicalId,
            DeletionProtectionEnabled: false,
          })
        );
        // Latch, never assign: a re-entry observes the guard already off by the previous attempt.
        if (observedProtectionOn) flip.flippedOffByThisRun = true;
        this.logger.debug(
          `Disabled DeletionProtectionEnabled on DynamoDB table ${logicalId}, waiting for ACTIVE`
        );
        try {
          await this.waitForTableActiveAfterUpdate(physicalId, TABLE_ACTIVE_WAIT_ATTEMPTS, budget);
        } catch (waitErr) {
          this.logger.debug(
            maskerOrIdentity(context?.maskSecrets)(
              `Could not wait for table ${physicalId} ACTIVE after disabling protection: ${describeAwsFailure(waitErr).detail}`
            )
          );
        }
      } catch (flipError) {
        if (!(flipError instanceof ResourceNotFoundException)) {
          this.logger.debug(
            maskerOrIdentity(context?.maskSecrets)(
              `Could not disable DeletionProtectionEnabled on ${physicalId}: ${describeAwsFailure(flipError).detail}`
            )
          );
        }
      }
    }

    // Recomputed per re-arm because the delete budget drains while the loop runs.
    const reArmPolls = (): {
      maxAttempts: number;
      budgetWait: ReturnType<typeof beginDeleteWait>;
      shortCapUnlessVectorBusy: number;
    } => {
      const wait = beginDeleteWait(
        VECTOR_INDEX_BUSY_REARM_MAX_ATTEMPTS,
        budget,
        'AWS::DynamoDB::Table'
      );
      return {
        maxAttempts: wait.grantedPolls,
        budgetWait: wait,
        shortCapUnlessVectorBusy: DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS,
      };
    };
    await deleteTableWithIndexBusyRetry({
      logicalId,
      physicalId,
      typeLabel: 'table',
      indexNoun: TABLE_INDEX_NOUN,
      maxRetries: TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
      logger: loopLogger,
      deleteTable: async () => {
        await this.dynamoDBClient.send(new DeleteTableCommand({ TableName: physicalId }));
        // AWS accepted the delete: nothing after this may re-enable protection.
        flip.deleteAccepted = true;
      },
      reArm: () =>
        waitForIndexesSettled({
          tableName: physicalId,
          logicalId,
          logger: loopLogger,
          describeTable: () =>
            this.dynamoDBClient.send(new DescribeTableCommand({ TableName: physicalId })),
          ...reArmPolls(),
          proceedNote: DELETE_INDEX_WAIT_PROCEED_NOTE,
        }),
      protectionFlip: flip,
      confirmTagRetry: async () => {
        if (!identityRead)
          return confirmTableForRetry(
            this.dynamoDBClient,
            physicalId,
            logicalId,
            resourceType,
            observedId,
            'check-region'
          )();
        try {
          await readRecordedTableIdentity.call(this, logicalId, physicalId, resourceType, context);
          return;
        } catch (error) {
          if (error instanceof RecordedIdentityError || error instanceof ResourceNotFoundException)
            throw error;
        }
        throw markNonRetryable(
          markNotGone(
            new RecordedIdentityError(
              'Cannot confirm the DynamoDB TableId after waiting for tags. The delete was not retried. Check the table before retrying.',
              resourceType,
              logicalId,
              physicalId
            )
          )
        );
      },
      tagWaitRemainingMs: () => budget.remainingMs(),
      shouldKeepRetrying: () => {
        if (!budget.isExhausted()) return true;
        loopLogger.warn(
          `DynamoDB table ${logicalId}: giving up the index-busy DeleteTable retry on ` +
            `${physicalId} — the delete path has spent its whole ` +
            `${Math.round(budget.totalMs / 60_000)}-minute budget, so the destroy fails on ` +
            `AWS's refusal; re-running it succeeds once the index is ACTIVE.`
        );
        return false;
      },
      sleepSeam: deleteTableRetryDelays,
    });
    // The delete is accepted, so this wait warns and returns when its own time runs out.
    const mask = maskerOrIdentity(context?.maskSecrets);
    await waitForGoneAfterDelete({
      what: mask(`DynamoDB table ${physicalId}`),
      resourceType,
      describe: async () => {
        try {
          const out = await this.dynamoDBClient.send(
            new DescribeTableCommand({ TableName: physicalId })
          );
          return out.Table?.TableStatus ?? 'UNKNOWN';
        } catch (describeError) {
          if (describeError instanceof ResourceNotFoundException) return undefined;
          throw describeError;
        }
      },
      logger: loopLogger,
      pollIntervalMs: tableDeleteGoneWait.pollIntervalMs,
      maxWaitMs: Math.min(
        halfTimeoutWaitCapMs('AWS::DynamoDB::Table', tableDeleteGoneWait.maxWaitMs),
        budget.remainingMs()
      ),
    });
    this.logger.debug(`Successfully deleted DynamoDB table ${logicalId}`);
    this.deleteBudgets.release(deleteBudgetKey(physicalId, context?.expectedRegion));
    this.protectionFlips.release(deleteBudgetKey(physicalId, context?.expectedRegion));
  } catch (error) {
    if (error instanceof RecordedIdentityError) {
      // Do not re-enable protection here: it is by name, and the table under that name is not
      // proven ours.
      if (flip.flippedOffByThisRun && !flip.deleteAccepted) {
        flip.flippedOffByThisRun = false;
        this.logger.warn(
          safeMsg`DynamoDB table ${logicalId}: this delete turned its deletion protection off, ` +
            `and cdkd did not turn it back on because it cannot confirm the DynamoDB table now under the ` +
            `name is the one it recorded; check the deletion protection of the one you keep.`
        );
      }
      throw error;
    }
    if (error instanceof ResourceNotFoundException) {
      const clientRegion = await this.dynamoDBClient.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      if (context?.failedCreateOrphan === true) {
        this.logger.info(
          safeMsg`  DynamoDB table ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
        );
      } else {
        this.logger.debug(`DynamoDB table ${physicalId} does not exist, skipping deletion`);
      }
      this.deleteBudgets.release(deleteBudgetKey(physicalId, context?.expectedRegion));
      this.protectionFlips.release(deleteBudgetKey(physicalId, context?.expectedRegion));
      return;
    }
    // Don't release the delete budget on a throw: a re-entered delete() must keep spending it.
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete DynamoDB table ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Delete classifiers read `NotFoundException` in a message as already deleted; only the typed
    // not-found above means gone.
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}

/** With a recorded TableId, a failed identity read must never fall through to a by-name delete. */
export async function readRecordedTableIdentity(
  this: DynamoDBTableProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context: DeleteContext | undefined
): Promise<DescribeTableCommandOutput | undefined> {
  if (recordedIdentityId(resourceType, context) === undefined) return undefined;
  const describe = async (): Promise<DescribeTableCommandOutput> => {
    try {
      return await this.dynamoDBClient.send(new DescribeTableCommand({ TableName: physicalId }));
    } catch (error) {
      throw (
        deniedIdentityReadRefusal(error, {
          label: 'DynamoDB table',
          permission: 'dynamodb:DescribeTable',
          resourceType,
          logicalId,
          physicalId,
          context,
        }) ?? error
      );
    }
  };
  let latest = await describe();
  await assertRecordedIdentity({
    label: 'DynamoDB table',
    replacedBy: 'a restore from a backup or to a point in time under the same table name',
    resourceType,
    logicalId,
    physicalId,
    liveId: latest.Table?.TableId,
    reread: async () => {
      latest = await describe();
      return latest.Table?.TableId;
    },
    context,
  });
  return latest;
}
