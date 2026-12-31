import {
  UpdateTableCommand,
  type GlobalSecondaryIndex,
  type GlobalSecondaryIndexUpdate,
  type OnDemandThroughput,
  type UpdateTableCommandInput,
} from '@aws-sdk/client-dynamodb';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { injectiveKey } from '../../../state/record-keys.js';
import { markUnsettled } from './projection.js';
import { TABLE_READ_PROVISIONED_KEY, TABLE_WRITE_PROVISIONED_KEY } from './replica-shape.js';
import { derivePerCallProvisionedThroughput, autoScalingTargetKey } from './capacity.js';
import { ON_DEMAND_LIMIT_RESET } from './throughput.js';
import { toSdkGlobalSecondaryIndexes, retainUnsendableCapacityMembers } from './gsi.js';
import { deepEqual, type RawCeiling } from './gsi-diff.js';
import { applyRegionalTarget } from './scaling-leftovers.js';
import { sendOwnRegionLimits } from './replica-limit-updates.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import type { UpdateInScopeLocals } from './update.js';
import type { UpdatePhasePlanResult } from './update-plan.js';

export type UpdatePhaseTableResult = Awaited<ReturnType<typeof updatePhaseTable>>;

export async function updatePhaseTable(
  this: DynamoDBGlobalTableProvider,
  scope: Pick<
    UpdateInScopeLocals,
    | 'previousProperties'
    | 'currentRegion'
    | 'context'
    | 'maskSecrets'
    | 'properties'
    | 'physicalId'
    | 'logicalId'
    | 'resourceType'
    | 'debug'
  > &
    Pick<
      UpdatePhasePlanResult,
      | 'desiredGsiUnusable'
      | 'oldBilling'
      | 'effectiveProperties'
      | 'billingUnusable'
      | 'recordedOldBilling'
      | 'newBilling'
      | 'keepLiveWriteScaling'
      | 'describeResp'
      | 'onDemandCeilingLive'
      | 'desiredCeilings'
      | 'flatUpdate'
      | 'flatChanged'
      | 'tableClassUpdate'
      | 'tableClassFromTemplate'
      | 'sseUpdate'
      | 'liveHasCrossRegionReplica'
      | 'deferredSseUpdate'
      | 'deferredSseFromTemplate'
      | 'sseFromTemplate'
      | 'keylessSseFromTemplate'
      | 'onUnusableGsiBlock'
      | 'onUnusablePreviousGsiBlock'
      | 'previousGsiUnusable'
      | 'liveWarmByIndexName'
      | 'literalWriteMoves'
      | 'tableCapacityChange'
      | 'staysReplicated'
    >
) {
  const {
    previousProperties,
    currentRegion,
    oldBilling,
    maskSecrets,
    properties,
    billingUnusable,
    recordedOldBilling,
    newBilling,
    keepLiveWriteScaling,
    describeResp,
    onDemandCeilingLive,
    desiredCeilings,
    flatUpdate,
    physicalId,
    logicalId,
    tableClassUpdate,
    tableClassFromTemplate,
    sseUpdate,
    liveHasCrossRegionReplica,
    sseFromTemplate,
    resourceType,
    liveWarmByIndexName,
    debug,
    literalWriteMoves,
    tableCapacityChange,
    staysReplicated,
  } = scope;
  let {
    desiredGsiUnusable,
    effectiveProperties,
    flatChanged,
    deferredSseUpdate,
    deferredSseFromTemplate,
    keylessSseFromTemplate,
    previousGsiUnusable,
  } = scope;
  const onUnusableGsiBlock: typeof scope.onUnusableGsiBlock = (message) => {
    desiredGsiUnusable = true;
    scope.onUnusableGsiBlock(message);
  };
  const onUnusablePreviousGsiBlock: typeof scope.onUnusablePreviousGsiBlock = (message) => {
    previousGsiUnusable = true;
    scope.onUnusablePreviousGsiBlock(message);
  };
  // Skipped GSI diff: record the validated previous list or drop the key; never record the
  // unusable desired value.
  if (desiredGsiUnusable) {
    let previousGsiProbeUnusable = false;
    toSdkGlobalSecondaryIndexes(
      previousProperties,
      currentRegion,
      oldBilling,
      'min',
      undefined,
      () => {
        previousGsiProbeUnusable = true;
      },
      maskSecrets
    );
    const previousIndexes = previousProperties['GlobalSecondaryIndexes'];
    effectiveProperties = { ...(effectiveProperties ?? properties) };
    if (!previousGsiProbeUnusable && previousIndexes !== undefined) {
      effectiveProperties['GlobalSecondaryIndexes'] = [...(previousIndexes as unknown[])];
    } else {
      delete effectiveProperties['GlobalSecondaryIndexes'];
    }
  }
  if (billingUnusable) {
    effectiveProperties = { ...(effectiveProperties ?? properties) };
    if (recordedOldBilling === undefined) {
      delete effectiveProperties['BillingMode'];
    } else {
      effectiveProperties['BillingMode'] = oldBilling;
    }
    effectiveProperties = retainUnsendableCapacityMembers(
      effectiveProperties,
      previousProperties,
      newBilling
    );
  }
  // -1 resets table ceilings (not replica overrides). Compare against the live value, not state,
  // which may record a ceiling AWS never got.
  const awsOnDemand = describeResp.Table?.OnDemandThroughput;
  const onDemandPayload: OnDemandThroughput = {};
  const resolveCeiling = (desired: RawCeiling, live: number | undefined): number | undefined => {
    // An unresolved declared value sends nothing; it must not take the reset (-1) branch.
    if (desired.declared) {
      if (desired.value === undefined) return undefined;
      return desired.value !== live ? desired.value : undefined;
    }
    if (onDemandCeilingLive && live !== undefined) return ON_DEMAND_LIMIT_RESET;
    return undefined;
  };
  const nextMaxRead = resolveCeiling(desiredCeilings.read, awsOnDemand?.MaxReadRequestUnits);
  const nextMaxWrite = resolveCeiling(desiredCeilings.write, awsOnDemand?.MaxWriteRequestUnits);
  const ownRegionRead = staysReplicated && newBilling !== 'PROVISIONED' ? nextMaxRead : undefined;
  if (nextMaxRead !== undefined && ownRegionRead === undefined) {
    onDemandPayload.MaxReadRequestUnits = nextMaxRead;
  }
  if (nextMaxWrite !== undefined) onDemandPayload.MaxWriteRequestUnits = nextMaxWrite;
  // Step 3 runs before the billing flip: on PROVISIONED -> PAY_PER_REQUEST, ceilings must wait
  // until after it.
  const deferCeilingsPastFlip =
    oldBilling === 'PROVISIONED' &&
    newBilling === 'PAY_PER_REQUEST' &&
    Object.keys(onDemandPayload).length > 0;
  if (
    newBilling !== 'PROVISIONED' &&
    !deferCeilingsPastFlip &&
    Object.keys(onDemandPayload).length > 0
  ) {
    flatUpdate.OnDemandThroughput = onDemandPayload;
    flatChanged = true;
  }
  if (flatChanged) {
    if (flatUpdate.DeletionProtectionEnabled !== undefined) markUnsettled('Replicas');
    if (flatUpdate.StreamSpecification !== undefined) markUnsettled('StreamSpecification');
    if (flatUpdate.OnDemandThroughput !== undefined) {
      markUnsettled('WriteOnDemandThroughputSettings', 'ReadOnDemandThroughputSettings');
    }
    // DynamoDB refuses a new view type on an enabled stream: disable, WAIT for ACTIVE, then
    // enable. Replicated tables must keep their stream.
    const liveStream = describeResp.Table?.StreamSpecification;
    const desiredStream = flatUpdate.StreamSpecification;
    if (
      !liveHasCrossRegionReplica &&
      desiredStream?.StreamEnabled === true &&
      liveStream?.StreamEnabled === true &&
      liveStream.StreamViewType !== desiredStream.StreamViewType
    ) {
      await this.dynamoDBClient.send(
        new UpdateTableCommand({
          TableName: physicalId,
          StreamSpecification: { StreamEnabled: false },
        })
      );
      await this.waitForTableActiveAfterUpdate(
        physicalId,
        logicalId,
        undefined,
        undefined,
        maskSecrets
      );
    }
    await this.dynamoDBClient.send(new UpdateTableCommand(flatUpdate));
    await this.waitForTableActiveAfterUpdate(
      physicalId,
      logicalId,
      undefined,
      undefined,
      maskSecrets
    );
    if (desiredStream !== undefined) {
      this.attributeCache.delete(injectiveKey(physicalId, 'StreamArn'));
    }
  }
  // TableClass and SSE must each be the only operation in an UpdateTable; wait across all
  // replicas. AWS-only corrections are best-effort.
  if (tableClassUpdate !== undefined) {
    await this.sendLocalSettingUpdate(
      { TableName: physicalId, TableClass: tableClassUpdate },
      tableClassFromTemplate,
      'TableClass',
      physicalId,
      logicalId,
      maskSecrets
    );
  }
  // DynamoDB rejects a customer managed key via SSESpecification on replicated tables; it goes
  // through ReplicaUpdates after the replica diff.
  if (sseUpdate?.KMSMasterKeyId !== undefined && liveHasCrossRegionReplica) {
    deferredSseUpdate = sseUpdate;
    deferredSseFromTemplate = sseFromTemplate;
  } else if (sseUpdate !== undefined) {
    await this.sendLocalSettingUpdate(
      { TableName: physicalId, SSESpecification: sseUpdate },
      sseFromTemplate,
      'encryption',
      physicalId,
      logicalId,
      maskSecrets
    );
    keylessSseFromTemplate =
      sseFromTemplate && sseUpdate.KMSMasterKeyId === undefined && liveHasCrossRegionReplica;
  }
  const gsiHandledByBillingFlip = new Set<string>();
  if (oldBilling !== newBilling) {
    const billingUpdate: UpdateTableCommandInput = {
      TableName: physicalId,
      BillingMode: newBilling as 'PROVISIONED' | 'PAY_PER_REQUEST',
    };
    if (newBilling === 'PROVISIONED') {
      billingUpdate.ProvisionedThroughput = derivePerCallProvisionedThroughput(
        properties,
        currentRegion,
        'seed',
        undefined,
        maskSecrets
      );
      // The flip to PROVISIONED must carry ProvisionedThroughput for the table AND every index in
      // the same UpdateTable.
      const provisionedIndexes = toSdkGlobalSecondaryIndexes(
        properties,
        currentRegion,
        newBilling,
        'seed',
        undefined,
        onUnusableGsiBlock,
        maskSecrets
      );
      // Includes indexes this deploy removes: they are still live at flip time, so take their
      // capacity from the previous template.
      const previousFlipIndexes = toSdkGlobalSecondaryIndexes(
        previousProperties,
        currentRegion,
        newBilling,
        'seed',
        undefined,
        onUnusablePreviousGsiBlock,
        maskSecrets
      );
      // Throw, don't skip: a skipped flip would still record PROVISIONED in state while the table
      // stays on-demand.
      if (desiredGsiUnusable || previousGsiUnusable) {
        throw new ProvisioningError(
          `Cannot flip AWS::DynamoDB::GlobalTable ${logicalId} to PROVISIONED while its ` +
            `GlobalSecondaryIndexes block is unusable: AWS requires per-index provisioned ` +
            `capacity in the same UpdateTable, and it cannot be derived from a malformed ` +
            `block (nor read from a table that is still on-demand). Fix the ` +
            `GlobalSecondaryIndexes value — in the template, or in the cdkd state record ` +
            `on a rollback / drift --revert replay — and re-deploy. The table is ` +
            `unchanged.`,
          resourceType,
          logicalId,
          physicalId
        );
      }
      const previousByIndexName = new Map<string, GlobalSecondaryIndex>();
      for (const gsi of previousFlipIndexes) {
        if (gsi.IndexName) previousByIndexName.set(gsi.IndexName, gsi);
      }
      const previousCfnIndexes = previousProperties['GlobalSecondaryIndexes'];
      const existingIndexNames = new Set(
        (Array.isArray(previousCfnIndexes) ? (previousCfnIndexes as unknown[]) : [])
          .map((entry) => (entry as Record<string, unknown> | null)?.['IndexName'])
          .filter((name): name is string => typeof name === 'string')
      );
      const byIndexName = new Map(previousByIndexName);
      const survivingIndexNames = new Set<string>();
      for (const gsi of provisionedIndexes) {
        if (!gsi.IndexName) continue;
        survivingIndexNames.add(gsi.IndexName);
        byIndexName.set(gsi.IndexName, gsi);
      }
      const indexUpdates: GlobalSecondaryIndexUpdate[] = [];
      for (const indexName of existingIndexNames) {
        const gsi = byIndexName.get(indexName);
        if (!gsi?.ProvisionedThroughput) continue;
        // Step 6 skips indexes handled here, so WarmThroughput changes must ride along; only when
        // changed, as AWS rejects decreases.
        const previousWarm = previousByIndexName.get(indexName)?.WarmThroughput;
        const warmChanged =
          gsi.WarmThroughput !== undefined && !deepEqual(gsi.WarmThroughput, previousWarm);
        const warmToSend = warmChanged
          ? this.warmThroughputForSend(
              indexName,
              gsi.WarmThroughput,
              liveWarmByIndexName,
              logicalId,
              physicalId,
              maskSecrets
            )
          : undefined;
        indexUpdates.push({
          Update: {
            IndexName: indexName,
            ProvisionedThroughput: gsi.ProvisionedThroughput,
            ...(warmToSend && { WarmThroughput: warmToSend }),
          },
        });
        if (survivingIndexNames.has(indexName)) gsiHandledByBillingFlip.add(indexName);
      }
      if (indexUpdates.length > 0) {
        billingUpdate.GlobalSecondaryIndexUpdates = indexUpdates;
      }
    }
    markUnsettled('BillingMode', 'WriteProvisionedThroughputSettings', TABLE_READ_PROVISIONED_KEY);
    // Replica reads and scalable targets go out after this switch. The retry of a failure in between
    // finds the table PROVISIONED, so it must not take the recorded ones as applied.
    if (newBilling === 'PROVISIONED') {
      markUnsettled('Replicas');
    }
    if (billingUpdate.GlobalSecondaryIndexUpdates !== undefined) {
      markUnsettled('GlobalSecondaryIndexes');
      for (const indexUpdate of billingUpdate.GlobalSecondaryIndexUpdates) {
        debug(
          `Sending UpdateTable GlobalSecondaryIndexUpdates Update for index ` +
            `${maskSecrets(indexUpdate.Update?.IndexName ?? '')} on ${physicalId} (with the billing mode change)`
        );
      }
    }
    await this.dynamoDBClient.send(new UpdateTableCommand(billingUpdate));
    await this.waitForTableActiveAfterUpdate(
      physicalId,
      logicalId,
      undefined,
      undefined,
      maskSecrets
    );
  }
  if (deferCeilingsPastFlip) {
    markUnsettled('WriteOnDemandThroughputSettings', 'ReadOnDemandThroughputSettings');
    await this.dynamoDBClient.send(
      new UpdateTableCommand({ TableName: physicalId, OnDemandThroughput: onDemandPayload })
    );
    await this.waitForTableActiveAfterUpdate(
      physicalId,
      logicalId,
      undefined,
      undefined,
      maskSecrets
    );
  }
  if (ownRegionRead !== undefined) {
    markUnsettled('ReadOnDemandThroughputSettings');
    await sendOwnRegionLimits.call(this, scope, {
      OnDemandThroughputOverride: { MaxReadRequestUnits: ownRegionRead },
    });
  }
  // Must run after the BillingMode flip; a flip to PAY_PER_REQUEST forces autoscaling teardown.
  const writeAutoScalingOld = (
    (previousProperties['WriteProvisionedThroughputSettings'] ?? {}) as Record<string, unknown>
  )['WriteCapacityAutoScalingSettings'] as Record<string, unknown> | undefined;
  const writeAutoScalingNew = (
    (properties['WriteProvisionedThroughputSettings'] ?? {}) as Record<string, unknown>
  )['WriteCapacityAutoScalingSettings'] as Record<string, unknown> | undefined;
  const billingFlippedToOnDemand = oldBilling === 'PROVISIONED' && newBilling === 'PAY_PER_REQUEST';
  const effectiveNewAutoScaling = billingFlippedToOnDemand ? undefined : writeAutoScalingNew;
  // Dimensions this update already applied: step 6b skips these, and still backfills any dimension
  // whose diff gate did not fire.
  const autoScalingApplied = new Set<string>();
  const autoScalingMeaningful = newBilling === 'PROVISIONED' || oldBilling === 'PROVISIONED';
  if (keepLiveWriteScaling) {
    effectiveProperties = {
      ...(effectiveProperties ?? properties),
      [TABLE_WRITE_PROVISIONED_KEY]: {
        ...(previousProperties[TABLE_WRITE_PROVISIONED_KEY] as Record<string, unknown>),
      },
    };
  }
  if (literalWriteMoves || keepLiveWriteScaling) {
    autoScalingApplied.add(
      autoScalingTargetKey({
        dimension: 'dynamodb:table:WriteCapacityUnits',
        region: currentRegion,
      })
    );
  }
  let writeCapacity = describeResp.Table?.ProvisionedThroughput?.WriteCapacityUnits;
  if (
    autoScalingMeaningful &&
    !literalWriteMoves &&
    !keepLiveWriteScaling &&
    !deepEqual(writeAutoScalingOld, effectiveNewAutoScaling)
  ) {
    const registered = await applyRegionalTarget(
      this,
      physicalId,
      { region: currentRegion, dimension: 'dynamodb:table:WriteCapacityUnits' },
      writeAutoScalingOld,
      effectiveNewAutoScaling,
      undefined,
      maskSecrets
    );
    // Registration can adjust capacity asynchronously; the next UpdateTable must not race it or
    // send the old write value.
    if (
      registered &&
      registered.minCapacity <= registered.maxCapacity &&
      oldBilling === 'PROVISIONED' &&
      writeCapacity !== undefined &&
      writeCapacity > 0 &&
      (writeCapacity < registered.minCapacity || writeCapacity > registered.maxCapacity)
    ) {
      const settled = await this.waitForGlobalTableSettled(
        physicalId,
        logicalId,
        maskSecrets,
        'ends-on-interrupt',
        {
          writeBounds: registered,
        }
      );
      writeCapacity = settled.ProvisionedThroughput?.WriteCapacityUnits;
    }
    autoScalingApplied.add(
      autoScalingTargetKey({
        dimension: 'dynamodb:table:WriteCapacityUnits',
        region: currentRegion,
      })
    );
  }
  // ProvisionedThroughput on a replicated table sets every region's read and clears overrides; a
  // no-change value is refused.
  if (tableCapacityChange) {
    const liveThroughput = describeResp.Table?.ProvisionedThroughput;
    const sendRead = tableCapacityChange.read ?? liveThroughput?.ReadCapacityUnits;
    const sendWrite = tableCapacityChange.write ?? writeCapacity;
    const readMoves = sendRead !== liveThroughput?.ReadCapacityUnits;
    const writeMoves = sendWrite !== writeCapacity;
    if (sendRead !== undefined && sendWrite !== undefined && (readMoves || writeMoves)) {
      markUnsettled(
        ...(readMoves ? tableCapacityChange.readKeys : []),
        ...(writeMoves ? [TABLE_WRITE_PROVISIONED_KEY] : [])
      );
      await this.dynamoDBClient.send(
        new UpdateTableCommand(
          staysReplicated
            ? {
                TableName: physicalId,
                ReplicaUpdates: [
                  {
                    Update: {
                      RegionName: currentRegion,
                      ProvisionedThroughputOverride: { ReadCapacityUnits: sendRead },
                    },
                  },
                ],
              }
            : {
                TableName: physicalId,
                ProvisionedThroughput: {
                  ReadCapacityUnits: sendRead,
                  WriteCapacityUnits: sendWrite,
                },
              }
        )
      );
      if (liveHasCrossRegionReplica) {
        await this.waitForGlobalTableSettled(
          physicalId,
          logicalId,
          maskSecrets,
          'ends-on-interrupt'
        );
      } else {
        await this.waitForTableActiveAfterUpdate(
          physicalId,
          logicalId,
          undefined,
          undefined,
          maskSecrets
        );
      }
    }
  }
  return {
    gsiHandledByBillingFlip,
    autoScalingApplied,
    effectiveProperties,
    deferredSseUpdate,
    deferredSseFromTemplate,
    keylessSseFromTemplate,
    desiredGsiUnusable,
    previousGsiUnusable,
  };
}
