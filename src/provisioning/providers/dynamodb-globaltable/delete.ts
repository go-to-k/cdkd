import { markNameTaken } from '../../name-taken.js';
import { RecordedIdentityError } from '../../recorded-identity.js';
import { halfTimeoutWaitCapMs } from '../../resource-timeout-registry.js';
import { confirmTableForRetry } from '../../dynamodb-retry-identity.js';
import {
  DeleteTableCommand,
  DescribeTableCommand,
  type DescribeTableCommandOutput,
  UpdateTableCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-dynamodb';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markDeleteStarted, type DeleteProgress } from '../../delete-started.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { isInterruptedWaitError } from '../../interrupt-watch.js';
import {
  DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS,
  GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
  DELETE_INDEX_WAIT_PROCEED_NOTE,
  TABLE_INDEX_NOUN,
  VECTOR_INDEX_BUSY_REARM_MAX_ATTEMPTS,
  acceptResentTableDelete,
  deleteTableWithIndexBusyRetry,
  hasTransitionalTableIndex,
  maskedLogger,
} from '../../dynamodb-index-busy-delete.js';
import {
  deleteBudgetReuseWindowMs,
  compensateRemovedDeletionProtection,
  deleteBudgetKey,
  isTerminalDeleteFailure,
  resolveDynamoDbDeleteBudgetClock,
  resolveDynamoDbDeleteBudgetMs,
  type ProtectionCompensationOutcome,
  type ProtectionFlipRecord,
} from '../dynamodb-delete-budget.js';
import { waitForGoneAfterDelete } from '../../delete-gone-wait.js';
import { createMaskedLogSinks } from '../../masked-retry-logger.js';
import type { SecretMasker } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  REPLICA_GONE_WAIT_ATTEMPTS,
  GLOBAL_TABLE_ACTIVE_WAIT_ATTEMPTS,
  TABLE_GONE_WAIT_ATTEMPTS,
  replicaDeleteGoneWait,
  deleteTableRetryDelays,
} from './capacity.js';
import { protectedDeleteMessage } from './protection-preflight.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { markNotGone } from '../../not-gone.js';
import { isUsableIdentityValue } from '../../../deployment/recorded-identity-attributes.js';
import { readRecordedTable } from '../dynamodb-recorded-table.js';
import { replicaTeardownPlan } from './delete-replicas.js';
import { declaredIndexTargets, owedAtDelete } from './scaling-leftovers.js';
import { joinedItems } from '../../../state/unsettled-properties.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';

export async function deleteResource(
  this: DynamoDBGlobalTableProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  const flip: ProtectionFlipRecord = this.protectionFlips.acquire(
    deleteBudgetKey(physicalId, context?.expectedRegion),
    deleteBudgetReuseWindowMs('AWS::DynamoDB::GlobalTable'),
    resolveDynamoDbDeleteBudgetClock()
  );
  const progress: DeleteProgress = { stripped: false };
  try {
    await this.deleteGlobalTableResource(
      logicalId,
      physicalId,
      resourceType,
      context,
      flip,
      progress,
      properties
    );
  } catch (error) {
    if (progress.stripped) markDeleteStarted(error);
    // Defaults to 'failed' so an unknown outcome retains the flip record.
    let outcome: ProtectionCompensationOutcome = 'failed';
    try {
      outcome = await compensateRemovedDeletionProtection({
        flip,
        error,
        logicalId,
        physicalId,
        typeLabel: 'GlobalTable',
        logger: this.logger,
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
      // A throwing logger must not replace the delete error.
    }
    {
      if (isTerminalDeleteFailure(error) && outcome !== 'failed') {
        this.protectionFlips.release(deleteBudgetKey(physicalId, context?.expectedRegion));
      }
    }
    throw error;
  }
}

export async function deleteGlobalTableResource(
  this: DynamoDBGlobalTableProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context: DeleteContext | undefined,
  flip: ProtectionFlipRecord,
  progress: DeleteProgress,
  properties?: Record<string, unknown>
): Promise<void> {
  const deleteMask: SecretMasker = context?.maskSecrets ?? ((text: string) => text);
  const deleteLog = createMaskedLogSinks(this.logger, deleteMask);
  const loopLogger = maskedLogger(this.logger, context?.maskSecrets, physicalId);
  const shownTable = deleteMask(physicalId);
  this.logger.debug(deleteMask(`Deleting DynamoDB GlobalTable ${logicalId}: ${shownTable}`));

  // Acquire the shared delete budget before the first call so the protection-flip wait is clamped
  // too.
  const budget = this.deleteBudgets.acquire(
    deleteBudgetKey(physicalId, context?.expectedRegion),
    resolveDynamoDbDeleteBudgetMs('AWS::DynamoDB::GlobalTable'),
    resolveDynamoDbDeleteBudgetClock(),
    deleteBudgetReuseWindowMs('AWS::DynamoDB::GlobalTable')
  );

  // Protection is turned back on by name, and the table under it is not proven ours.
  const keepProtectionOff = (): void => {
    if (!flip.flippedOffByThisRun || flip.deleteAccepted) return;
    flip.flippedOffByThisRun = false;
    this.logger.warn(
      safeMsg`DynamoDB GlobalTable ${logicalId}: this delete turned its deletion protection off, ` +
        `and cdkd did not turn it back on because it cannot confirm the table now under the name ` +
        `is the one it recorded; check the deletion protection of the one you keep.`
    );
  };

  // Before the protection flip, the scaling targets and the replicas: each is reached by name.
  let identityRead: DescribeTableCommandOutput | undefined;
  let alreadyGone: ResourceNotFoundException | undefined;
  try {
    identityRead = await readRecordedTable(this.dynamoDBClient, {
      label: 'DynamoDB GlobalTable',
      logicalId,
      physicalId,
      resourceType,
      context,
    });
  } catch (error) {
    if (error instanceof ResourceNotFoundException) {
      alreadyGone = error;
    } else if (error instanceof RecordedIdentityError) {
      keepProtectionOff();
      throw error;
    } else {
      if (error instanceof ProvisioningError) throw error;
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapDeleteError(
        deleteLog,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to describe DynamoDB GlobalTable ${logicalId} before delete: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  if (identityRead) throwIfDeadlineExpired();
  let beforeFlipId: string | undefined;
  if (context?.removeProtection === true && alreadyGone === undefined) {
    try {
      let observedProtectionOn = false;
      try {
        const before =
          identityRead ??
          (await this.dynamoDBClient.send(new DescribeTableCommand({ TableName: physicalId })));
        beforeFlipId = before.Table?.TableId;
        observedProtectionOn = before.Table?.DeletionProtectionEnabled === true;
      } catch (observeError) {
        this.logger.debug(
          deleteMask(
            `Could not read DeletionProtectionEnabled on ${shownTable} before disabling it: ${describeAwsFailure(observeError).detail}`
          )
        );
      }
      await this.dynamoDBClient.send(
        new UpdateTableCommand({
          TableName: physicalId,
          DeletionProtectionEnabled: false,
        })
      );
      // Latch, never assign: on re-entry protection reads off because the previous attempt turned
      // it off.
      if (observedProtectionOn) flip.flippedOffByThisRun = true;
      this.logger.debug(`Disabled DeletionProtectionEnabled on ${logicalId}, waiting for ACTIVE`);
      try {
        await this.waitForTableActiveAfterUpdate(
          physicalId,
          logicalId,
          GLOBAL_TABLE_ACTIVE_WAIT_ATTEMPTS,
          budget,
          context?.maskSecrets
        );
      } catch (waitErr) {
        this.logger.debug(
          deleteMask(
            `Could not wait for table ${shownTable} ACTIVE after protection flip: ${describeAwsFailure(waitErr).detail}`
          )
        );
      }
    } catch (flipError) {
      if (!(flipError instanceof ResourceNotFoundException)) {
        this.logger.debug(
          deleteMask(
            `Could not disable DeletionProtectionEnabled on ${shownTable}: ${describeAwsFailure(flipError).detail}`
          )
        );
      }
    }
  }

  let currentRegion: string;
  try {
    currentRegion = await this.dynamoDBClient.config.region();
  } catch (regionErr) {
    const cause = regionErr instanceof Error ? regionErr : undefined;
    throw new ProvisioningError(
      `Could not resolve client region for DynamoDB GlobalTable ${logicalId} delete — would risk dropping the local replica`,
      resourceType,
      logicalId,
      physicalId,
      cause
    );
  }

  // Scalable targets outlive replicas and tables and are inherited by a same-named table;
  // deregister before each delete.
  let preDeleteTable:
    | {
        readonly TableId?: string | undefined;
        readonly GlobalSecondaryIndexes?:
          | ReadonlyArray<{ readonly IndexStatus?: string | undefined }>
          | undefined;
        readonly VectorIndexes?:
          | ReadonlyArray<{ readonly IndexStatus?: string | undefined }>
          | undefined;
      }
    | undefined;
  let indexNoun: string | undefined;
  const droppedKey = deleteBudgetKey(physicalId, context?.expectedRegion);
  const droppedReplicaRegions = this.droppedReplicaRegions.get(droppedKey) ?? new Set<string>();
  this.droppedReplicaRegions.set(droppedKey, droppedReplicaRegions);
  const targetsPending = this.replicaTargetsPending.get(droppedKey) ?? new Set<string>();
  this.replicaTargetsPending.set(droppedKey, targetsPending);
  const owed = owedAtDelete(
    joinedItems(context?.owedItems, this.owedByFailedUpdate.get(physicalId)),
    currentRegion
  );
  // `liveIndexes`: the indexes of a table that exists; its targets there are removed anyway.
  const removeOwedLocalTargets = async (liveIndexes?: readonly string[]): Promise<void> => {
    // CloudFormation leaves the declared targets of a table deleted by hand.
    const declared = liveIndexes ? declaredIndexTargets(properties, currentRegion) : [];
    const done = new Set<string>();
    for (const { dimension, indexName } of [...owed.localTargets, ...declared]) {
      if (liveIndexes && (indexName === undefined || liveIndexes.includes(indexName))) continue;
      const key = `${dimension} ${indexName}`;
      if (done.has(key)) continue;
      done.add(key);
      await this.applyAutoScalingDiff(
        physicalId,
        dimension,
        {},
        undefined,
        await this.getLocalAutoScalingClient(),
        indexName,
        budget,
        deleteMask,
        progress
      );
    }
  };
  // After a wait, another table can hold the name.
  const confirmSameTable = async (): Promise<void> => {
    const expected = preDeleteTable?.TableId;
    if (!isUsableIdentityValue(expected)) return;
    let current: DescribeTableCommandOutput;
    try {
      current = await this.dynamoDBClient.send(new DescribeTableCommand({ TableName: physicalId }));
    } catch (error) {
      // Without a recorded id the delete goes by name, whatever a failed read says.
      if (!identityRead) return;
      if (error instanceof ResourceNotFoundException) alreadyGone = error;
      throw error;
    }
    const found = current.Table?.TableId;
    if (found === expected || (!identityRead && !isUsableIdentityValue(found))) return;
    keepProtectionOff();
    const refusal = markNonRetryable(
      markNotGone(
        new RecordedIdentityError(
          isUsableIdentityValue(found)
            ? 'Another DynamoDB table took the name while cdkd was removing the replicas or waiting for the indexes. It was not deleted. Check which table holds the name before retrying.'
            : 'Cannot confirm the DynamoDB TableId after removing the replicas or waiting for the indexes. The table was not deleted. Check which table holds the name before retrying.',
          resourceType,
          logicalId,
          physicalId
        )
      )
    );
    throw isUsableIdentityValue(found) ? markNameTaken(refusal) : refusal;
  };
  try {
    if (alreadyGone) throw alreadyGone;
    // After a protection flip the first read is stale.
    const describe =
      (beforeFlipId === undefined ? identityRead : undefined) ??
      (await this.dynamoDBClient.send(new DescribeTableCommand({ TableName: physicalId })));
    const replicas = describe.Table?.Replicas ?? [];
    preDeleteTable = describe.Table;
    if (beforeFlipId && preDeleteTable?.TableId !== beforeFlipId) {
      flip.flippedOffByThisRun = false;
      const refusal = markNonRetryable(
        new ProvisioningError(
          'Cannot confirm the GlobalTable after disabling deletion protection. Check which table holds the name and its protection before retrying.',
          resourceType,
          logicalId,
          physicalId
        )
      );
      throw isUsableIdentityValue(preDeleteTable?.TableId) ? markNameTaken(refusal) : refusal;
    }
    // Refuse before the first write if any copy is protected, or replicas get stripped before the
    // delete is refused.
    if (context?.removeProtection !== true) {
      const protectedRegions = await this.protectedRegionsBeforeDelete(
        physicalId,
        currentRegion,
        describe.Table,
        deleteMask
      );
      if (protectedRegions.length > 0) {
        throw markNonRetryable(
          new ProvisioningError(
            protectedDeleteMessage(
              logicalId,
              shownTable,
              protectedRegions,
              context?.stackDestroy === true,
              [...droppedReplicaRegions]
            ),
            resourceType,
            logicalId,
            physicalId
          )
        );
      }
    }
    if ((describe.Table?.VectorIndexes ?? []).length > 0) indexNoun = TABLE_INDEX_NOUN;
    const tableIndexNames = (describe.Table?.GlobalSecondaryIndexes ?? [])
      .map((gsi) => gsi.IndexName)
      .filter((name): name is string => typeof name === 'string');
    const plan = replicaTeardownPlan(describe.Table, currentRegion);
    if (plan.batched) {
      await this.dropAllReplicasAtOnce({
        tableName: physicalId,
        logicalId,
        plan,
        tableIndexNames,
        removeProtection: context?.removeProtection === true,
        budget,
        maskSecrets: deleteMask,
        progress,
        droppedReplicaRegions,
        targetsPending,
      });
    }
    for (const region of recordedReplicaRegions(properties)) {
      if (region !== currentRegion) targetsPending.add(region);
    }
    for (const region of owed.regions) targetsPending.add(region);
    for (const region of [...targetsPending]) {
      if (plan.replicaRegions.includes(region)) continue;
      await this.deregisterRemovedReplicaScalableTargets(physicalId, region, {
        budget,
        maskSecrets: deleteMask,
        progress,
      });
      targetsPending.delete(region);
    }
    for (const replica of plan.batched ? [] : replicas) {
      const region = replica.RegionName;
      if (!region || region === currentRegion) continue;
      try {
        await this.applyAutoScalingDiff(
          physicalId,
          'dynamodb:table:ReadCapacityUnits',
          {} /* Placeholder: any non-undefined old settings forces teardown. */,
          undefined,
          this.getRegionalAutoScalingClient(region),
          undefined,
          budget,
          deleteMask,
          progress
        );
        // Use the table's index list: a replica that inherits throughput may omit its own
        // GlobalSecondaryIndexes.
        for (const indexName of tableIndexNames) {
          await this.applyAutoScalingDiff(
            physicalId,
            'dynamodb:index:ReadCapacityUnits',
            {},
            undefined,
            this.getRegionalAutoScalingClient(region),
            indexName,
            budget,
            deleteMask,
            progress
          );
        }
        throwIfDeadlineExpired();
        await this.dropReplicaForDelete(
          physicalId,
          region,
          context?.removeProtection === true,
          logicalId,
          budget,
          deleteMask
        );
        progress.stripped = true;
        await this.waitForReplicaGone(
          physicalId,
          region,
          logicalId,
          REPLICA_GONE_WAIT_ATTEMPTS,
          budget,
          context?.maskSecrets
        );
        droppedReplicaRegions.add(region);
        await this.deregisterRemovedReplicaScalableTargets(physicalId, region, {
          budget,
          maskSecrets: deleteMask,
          progress,
        });
      } catch (replicaErr) {
        if (!(replicaErr instanceof ResourceNotFoundException)) {
          throw replicaErr;
        }
      }
    }
    if (plan.batched || plan.replicaRegions.length > 0) await confirmSameTable();
    const localAsClient = await this.getLocalAutoScalingClient();
    await this.applyAutoScalingDiff(
      physicalId,
      'dynamodb:table:ReadCapacityUnits',
      {},
      undefined,
      localAsClient,
      undefined,
      budget,
      deleteMask,
      progress
    );
    await this.applyAutoScalingDiff(
      physicalId,
      'dynamodb:table:WriteCapacityUnits',
      {},
      undefined,
      localAsClient,
      undefined,
      budget,
      deleteMask,
      progress
    );
    for (const indexName of tableIndexNames) {
      await this.applyAutoScalingDiff(
        physicalId,
        'dynamodb:index:WriteCapacityUnits',
        {},
        undefined,
        localAsClient,
        indexName,
        budget,
        deleteMask,
        progress
      );
      await this.applyAutoScalingDiff(
        physicalId,
        'dynamodb:index:ReadCapacityUnits',
        {},
        undefined,
        localAsClient,
        indexName,
        budget,
        deleteMask,
        progress
      );
    }
    await removeOwedLocalTargets(tableIndexNames);
  } catch (describeErr) {
    if (describeErr instanceof ProvisioningError) throw describeErr;
    if (isInterruptedWaitError(describeErr)) throw describeErr;
    // markNotGone: another object's not-found must not read as this table being gone, which would
    // drop the state row.
    if (!(describeErr instanceof ResourceNotFoundException)) {
      const cause = describeErr instanceof Error ? describeErr : undefined;
      throw this.wrapDeleteError(
        deleteLog,
        describeErr,
        (text) =>
          new ProvisioningError(
            `Failed to describe DynamoDB GlobalTable ${logicalId} before delete: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  try {
    if (alreadyGone) throw alreadyGone;
    if (hasTransitionalTableIndex(preDeleteTable)) {
      deleteLog.debug(`Waiting for indexes on ${physicalId} to settle before DeleteTable`);
      await this.waitForIndexesActive(physicalId, logicalId, {
        proceedNote: DELETE_INDEX_WAIT_PROCEED_NOTE,
        budget,
        ...(context?.maskSecrets && { maskSecrets: context.maskSecrets }),
      });
      await confirmSameTable();
    }
    await deleteTableWithIndexBusyRetry({
      logicalId,
      physicalId,
      typeLabel: 'GlobalTable',
      ...(indexNoun !== undefined && { indexNoun }),
      maxRetries: GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
      logger: loopLogger,
      deleteTable: async () => {
        await acceptResentTableDelete(() =>
          this.dynamoDBClient.send(new DeleteTableCommand({ TableName: physicalId }))
        );
        flip.deleteAccepted = true;
      },
      reArm: async () => {
        await this.waitForIndexesActive(physicalId, logicalId, {
          maxAttempts: VECTOR_INDEX_BUSY_REARM_MAX_ATTEMPTS,
          shortCapUnlessVectorBusy: DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS,
          proceedNote: DELETE_INDEX_WAIT_PROCEED_NOTE,
          budget,
          ...(context?.maskSecrets && { maskSecrets: context.maskSecrets }),
        });
        await confirmSameTable();
      },
      protectionFlip: flip,
      confirmTagRetry: confirmTableForRetry(
        this.dynamoDBClient,
        physicalId,
        logicalId,
        resourceType,
        beforeFlipId ?? preDeleteTable?.TableId,
        'check-region'
      ),
      tagWaitRemainingMs: () => budget.remainingMs(),
      shouldKeepRetrying: () => {
        if (!budget.isExhausted()) return true;
        loopLogger.warn(
          `DynamoDB GlobalTable ${logicalId}: giving up the index-busy DeleteTable retry on ` +
            `${physicalId} — the delete path has spent its whole ` +
            `${Math.round(budget.totalMs / 60_000)}-minute budget, so the destroy fails on ` +
            `AWS's refusal; re-running it succeeds once the index is ACTIVE.`
        );
        return false;
      },
      sleepSeam: deleteTableRetryDelays,
    });
    await this.waitForTableGone(
      physicalId,
      logicalId,
      TABLE_GONE_WAIT_ATTEMPTS,
      budget,
      context?.maskSecrets
    );
    // Dropped replicas stay DELETING for minutes after the source stops listing them; wait so
    // dependents aren't deleted under a live copy.
    await Promise.all(
      [...droppedReplicaRegions].map((region) =>
        waitForGoneAfterDelete({
          what: deleteMask(`DynamoDB GlobalTable ${physicalId} replica in ${region}`),
          resourceType,
          consequence:
            `AWS finishes the delete on its side; until it does, the table still exists in ` +
            `${region}, and a dependent deleted in the meantime (such as its KMS key) goes ` +
            `while it is still in use.`,
          describe: async () => {
            try {
              const out = await this.getRegionalClient(region).send(
                new DescribeTableCommand({ TableName: physicalId })
              );
              return out.Table?.TableStatus ?? 'UNKNOWN';
            } catch (describeError) {
              if (describeError instanceof ResourceNotFoundException) return undefined;
              throw describeError;
            }
          },
          logger: loopLogger,
          pollIntervalMs: replicaDeleteGoneWait.pollIntervalMs,
          maxWaitMs: Math.min(
            halfTimeoutWaitCapMs('AWS::DynamoDB::GlobalTable', replicaDeleteGoneWait.maxWaitMs),
            budget.remainingMs()
          ),
        })
      )
    );
    this.logger.debug(`Successfully deleted DynamoDB GlobalTable ${logicalId}`);
    this.deleteBudgets.release(deleteBudgetKey(physicalId, context?.expectedRegion));
    this.protectionFlips.release(deleteBudgetKey(physicalId, context?.expectedRegion));
    this.droppedReplicaRegions.delete(droppedKey);
    this.replicaTargetsPending.delete(droppedKey);
    this.owedByFailedUpdate.delete(physicalId);
  } catch (error) {
    if (error instanceof ResourceNotFoundException) {
      const clientRegion = await this.dynamoDBClient.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      if (context?.failedCreateOrphan === true) {
        this.logger.info(
          safeMsg`  DynamoDB GlobalTable ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
        );
      } else {
        this.logger.debug(`DynamoDB GlobalTable ${physicalId} does not exist, skipping`);
      }
      // The table's targets outlive it, and the record that names them goes now.
      for (const region of owed.regions) {
        await this.deregisterRemovedReplicaScalableTargets(physicalId, region, {
          budget,
          maskSecrets: deleteMask,
          progress,
        });
      }
      await removeOwedLocalTargets();
      this.deleteBudgets.release(deleteBudgetKey(physicalId, context?.expectedRegion));
      this.droppedReplicaRegions.delete(droppedKey);
      this.replicaTargetsPending.delete(droppedKey);
      this.owedByFailedUpdate.delete(physicalId);
      this.protectionFlips.release(deleteBudgetKey(physicalId, context?.expectedRegion));
      return;
    }
    if (error instanceof RecordedIdentityError) {
      keepProtectionOff();
      throw error;
    }
    // Don't release the delete budget on a throw: a re-entered delete() must keep spending it.
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapDeleteError(
      deleteLog,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete DynamoDB GlobalTable ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        ),
      indexNoun
    );
  }
}

function recordedReplicaRegions(properties: Record<string, unknown> | undefined): string[] {
  const replicas = properties?.['Replicas'];
  if (!Array.isArray(replicas)) return [];
  return replicas
    .map((replica) => (replica as { Region?: unknown } | null)?.Region)
    .filter((region): region is string => typeof region === 'string' && region !== '');
}
