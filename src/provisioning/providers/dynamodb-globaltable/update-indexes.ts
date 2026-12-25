import { withoutReplicasIn } from './scalable-target-regions.js';
import {
  DescribeTableCommand,
  DescribeTimeToLiveCommand,
  UpdateTableCommand,
  UpdateTimeToLiveCommand,
  type AttributeDefinition,
  type GlobalSecondaryIndex,
  type GlobalSecondaryIndexDescription,
  type GlobalSecondaryIndexUpdate,
  type OnDemandThroughput,
  type ReplicaGlobalSecondaryIndex,
  type TimeToLiveDescription,
  type UpdateGlobalSecondaryIndexAction,
} from '@aws-sdk/client-dynamodb';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  isTtlAlreadyDisabled,
  isTtlAlreadyEnabled,
  isTtlRateLimited,
  planTimeToLive,
  sendTtlWaitingOutRateLimit,
  ttlEnableWithoutNameRefusal,
} from '../../dynamodb-ttl.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { coerceWarmThroughput } from '../../dynamodb-warm-throughput.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { markAttemptedItems, markUnsettled, sentence } from './projection.js';
import {
  collectAutoScalingTargets,
  STREAM_SPECIFICATION_KEY,
  replicationImpliedStreamSpecification,
} from './capacity.js';
import { sameLimit } from './replica-limit-updates.js';
import { ON_DEMAND_LIMIT_RESET } from './throughput.js';
import { liveCapacityAlreadyMatches } from '../dynamodb-table/capacity.js';
import { toSdkGlobalSecondaryIndexes, collectRawOnDemandDeclarations } from './gsi.js';
import {
  collectUncomparableCapacityGsiNames,
  buildLiveRecoveryGsiBaseline,
  diffGlobalSecondaryIndexes,
  deepEqual,
  gsiImmutableMembersChanged,
} from './gsi-diff.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import type { UpdateInScopeLocals } from './update.js';
import type { UpdatePhasePlanResult } from './update-plan.js';
import type { UpdatePhaseTableResult } from './update-table.js';
import { sendNewIndexReads, type UpdatePhaseReplicasResult } from './update-replicas.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

export async function updatePhaseIndexes(
  this: DynamoDBGlobalTableProvider,
  scope: Pick<
    UpdateInScopeLocals,
    | 'previousProperties'
    | 'currentRegion'
    | 'maskSecrets'
    | 'properties'
    | 'warn'
    | 'logicalId'
    | 'physicalId'
    | 'debug'
    | 'newAttrs'
    | 'context'
    | 'log'
    | 'resourceType'
  > &
    Pick<
      UpdatePhasePlanResult,
      | 'oldBilling'
      | 'onUnusablePreviousGsiBlock'
      | 'desiredSdkIndexes'
      | 'describeResp'
      | 'newBilling'
      | 'liveBillingMode'
      | 'liveIndexNames'
      | 'unlisted'
      | 'liveWarmByIndexName'
      | 'vectorIndexPlan'
    > &
    Pick<
      UpdatePhaseTableResult,
      | 'previousGsiUnusable'
      | 'desiredGsiUnusable'
      | 'gsiHandledByBillingFlip'
      | 'autoScalingApplied'
      | 'effectiveProperties'
    > &
    Pick<UpdatePhasePlanResult, 'staysReplicated'> &
    Pick<UpdatePhaseReplicasResult, 'addedReplicaRegions' | 'replicaKeepOnRemoval'>
) {
  const {
    previousProperties,
    currentRegion,
    oldBilling,
    maskSecrets,
    desiredSdkIndexes,
    describeResp,
    newBilling,
    liveBillingMode,
    properties,
    liveIndexNames,
    unlisted,
    warn,
    logicalId,
    physicalId,
    desiredGsiUnusable,
    debug,
    liveWarmByIndexName,
    newAttrs,
    gsiHandledByBillingFlip,
    vectorIndexPlan,
    autoScalingApplied,
    addedReplicaRegions,
    replicaKeepOnRemoval,
    context,
    log,
    resourceType,
    staysReplicated,
  } = scope;
  let { previousGsiUnusable, effectiveProperties } = scope;
  // The earlier phase's closure sets its own copy of previousGsiUnusable, so set this phase's copy
  // too.
  const onUnusablePreviousGsiBlock: typeof scope.onUnusablePreviousGsiBlock = (message) => {
    previousGsiUnusable = true;
    scope.onUnusablePreviousGsiBlock(message);
  };
  // Translate before reading previousGsiUnusable: this call may be the one that sets it.
  const previousTranslatedIndexes = toSdkGlobalSecondaryIndexes(
    previousProperties,
    currentRegion,
    oldBilling,
    'min',
    undefined,
    onUnusablePreviousGsiBlock,
    maskSecrets
  );
  // Live-recovery baseline: live indexes absent from the template are in neither side, so never
  // deleted.
  const previousSdkIndexes = previousGsiUnusable
    ? buildLiveRecoveryGsiBaseline(desiredSdkIndexes, describeResp.Table?.GlobalSecondaryIndexes, {
        carryLiveValues: oldBilling === newBilling && liveBillingMode === newBilling,
        liveBillingMode,
        uncomparableCapacityIndexNames: collectUncomparableCapacityGsiNames(
          properties,
          currentRegion
        ),
      })
    : previousTranslatedIndexes;
  if (previousGsiUnusable) {
    const desiredNames = new Set(
      desiredSdkIndexes
        .map((gsi) => gsi.IndexName)
        .filter((name): name is string => typeof name === 'string')
    );
    const liveOnly = [...liveIndexNames].filter((name) => !desiredNames.has(name));
    if (liveOnly.length > 0) {
      warn(
        `AWS::DynamoDB::GlobalTable ${logicalId}: ${liveOnly
          .map((n) => maskSecrets(n))
          .join(', ')} exist(s) on the ` +
          `table but not in the template. No Delete is issued while the recorded ` +
          `GlobalSecondaryIndexes are unusable — a junk state record cannot prove cdkd ` +
          `created them, and an index delete is irreversible. This does NOT self-heal, ` +
          `and no later cdkd deploy will remove them: delete the index directly, e.g.: ` +
          pasteableAwsCommand(
            maskSecrets
          )`aws dynamodb update-table --table-name ${physicalId} --global-secondary-index-updates '[{"Delete":{"IndexName":"<name>"}}]'`.render()
      );
    }
  }
  // An unusable desired GSI list reads as empty: diffing it would delete or re-create every GSI,
  // so send no GSI action.
  const gsiDiff: ReturnType<typeof diffGlobalSecondaryIndexes> = desiredGsiUnusable
    ? { added: [], removed: [], modified: [] }
    : diffGlobalSecondaryIndexes(previousSdkIndexes, desiredSdkIndexes);
  const rawOnDemandDeclarations = collectRawOnDemandDeclarations(properties, currentRegion);
  const previousSdkByName = new Map<string, GlobalSecondaryIndex>();
  for (const prev of previousSdkIndexes) {
    if (prev.IndexName) previousSdkByName.set(prev.IndexName, prev);
  }
  for (const gsi of gsiDiff.removed) {
    throwIfDeadlineExpired();
    if (!gsi.IndexName) continue;
    const gsiUpdate: GlobalSecondaryIndexUpdate = {
      Delete: { IndexName: gsi.IndexName },
    };
    markUnsettled('GlobalSecondaryIndexes');
    debug(
      `Sending UpdateTable GlobalSecondaryIndexUpdates Delete for index ` +
        `${maskSecrets(gsi.IndexName)} on ${physicalId}`
    );
    throwIfDeadlineExpired();
    await this.dynamoDBClient.send(
      new UpdateTableCommand({
        TableName: physicalId,
        GlobalSecondaryIndexUpdates: [gsiUpdate],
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
  const byRegion =
    newBilling !== 'PROVISIONED' &&
    (staysReplicated || [...addedReplicaRegions].some((region) => region !== currentRegion));
  const ownReads: ReplicaGlobalSecondaryIndex[] = [];
  const holdRead = (
    name: string,
    limits: OnDemandThroughput,
    live: OnDemandThroughput | undefined
  ): OnDemandThroughput => {
    if (!byRegion) return limits;
    const { MaxReadRequestUnits: read, MaxWriteRequestUnits: write } = limits;
    if (read !== undefined && !sameLimit(read, live?.MaxReadRequestUnits)) {
      markUnsettled('GlobalSecondaryIndexes');
      ownReads.push({
        IndexName: name,
        OnDemandThroughputOverride: { MaxReadRequestUnits: read },
      });
    }
    return write !== undefined && !sameLimit(write, live?.MaxWriteRequestUnits)
      ? { MaxWriteRequestUnits: write }
      : {};
  };
  for (const gsi of gsiDiff.added) {
    throwIfDeadlineExpired();
    if (!gsi.IndexName || !gsi.KeySchema || !gsi.Projection) continue;
    const addedWarmToSend = this.warmThroughputForSend(
      gsi.IndexName,
      gsi.WarmThroughput,
      liveWarmByIndexName,
      logicalId,
      physicalId,
      maskSecrets
    );
    const createLimits = holdRead(gsi.IndexName, gsi.OnDemandThroughput ?? {}, undefined);
    const gsiUpdate: GlobalSecondaryIndexUpdate = {
      Create: {
        IndexName: gsi.IndexName,
        KeySchema: gsi.KeySchema,
        Projection: gsi.Projection,
        ...(gsi.ProvisionedThroughput && {
          ProvisionedThroughput: gsi.ProvisionedThroughput,
        }),
        ...(Object.keys(createLimits).length > 0 && { OnDemandThroughput: createLimits }),
        ...(addedWarmToSend && { WarmThroughput: addedWarmToSend }),
      },
    };
    markUnsettled('GlobalSecondaryIndexes');
    debug(
      `Sending UpdateTable GlobalSecondaryIndexUpdates Create for index ` +
        `${maskSecrets(gsi.IndexName ?? '')} on ${physicalId}`
    );
    throwIfDeadlineExpired();
    await this.dynamoDBClient.send(
      new UpdateTableCommand({
        TableName: physicalId,
        AttributeDefinitions: newAttrs,
        GlobalSecondaryIndexUpdates: [gsiUpdate],
      })
    );
    markAttemptedItems('GlobalSecondaryIndexes', [gsi.IndexName]);
    await this.waitForTableActiveAfterUpdate(
      physicalId,
      logicalId,
      undefined,
      undefined,
      maskSecrets
    );
  }
  for (const gsi of gsiDiff.modified) {
    throwIfDeadlineExpired();
    if (typeof gsi.IndexName !== 'string' || gsi.IndexName.length === 0) continue;
    if (gsiHandledByBillingFlip.has(gsi.IndexName)) continue;
    const billingFlipped = oldBilling !== newBilling;
    const update: UpdateGlobalSecondaryIndexAction = { IndexName: gsi.IndexName };
    // On-demand limits: omitting a dropped member keeps the old ceiling, so send -1 to reset
    // (reads back absent).
    const previousOnDemand = previousSdkByName.get(gsi.IndexName)?.OnDemandThroughput;
    const declared = rawOnDemandDeclarations.get(gsi.IndexName);
    const onDemand: OnDemandThroughput = { ...gsi.OnDemandThroughput };
    // Test drops against raw CFn keys: a value that failed coercion is not a removal and must not
    // send -1.
    if (!billingFlipped && previousOnDemand) {
      if (
        previousOnDemand.MaxReadRequestUnits !== undefined &&
        onDemand.MaxReadRequestUnits === undefined &&
        !declared?.readDeclared
      ) {
        onDemand.MaxReadRequestUnits = ON_DEMAND_LIMIT_RESET;
      }
      if (
        previousOnDemand.MaxWriteRequestUnits !== undefined &&
        onDemand.MaxWriteRequestUnits === undefined &&
        !declared?.writeDeclared
      ) {
        onDemand.MaxWriteRequestUnits = ON_DEMAND_LIMIT_RESET;
      }
    }
    const tableWide = holdRead(
      gsi.IndexName,
      onDemand,
      liveIndexDescription(describeResp.Table?.GlobalSecondaryIndexes, gsi.IndexName)
        ?.OnDemandThroughput
    );
    if (Object.keys(tableWide).length > 0) update.OnDemandThroughput = tableWide;
    // DynamoDB refuses an index throughput Update equal to the current value, so send only what
    // differs from live.
    const capacityAlreadyLive =
      gsi.ProvisionedThroughput !== undefined &&
      liveBillingMode === 'PROVISIONED' &&
      liveCapacityAlreadyMatches(
        liveIndexDescription(describeResp.Table?.GlobalSecondaryIndexes, gsi.IndexName)
          ?.ProvisionedThroughput,
        gsi.ProvisionedThroughput
      );
    if (!billingFlipped && gsi.ProvisionedThroughput && !capacityAlreadyLive) {
      update.ProvisionedThroughput = gsi.ProvisionedThroughput;
    }
    // Warm throughput is increase-only, so send it only when it differs, even on a billing flip.
    const previousSdk = previousSdkByName.get(gsi.IndexName);
    if (
      gsi.WarmThroughput !== undefined &&
      !deepEqual(gsi.WarmThroughput, previousSdk?.WarmThroughput)
    ) {
      const warmToSend = this.warmThroughputForSend(
        gsi.IndexName,
        gsi.WarmThroughput,
        liveWarmByIndexName,
        logicalId,
        physicalId,
        maskSecrets
      );
      if (warmToSend) update.WarmThroughput = warmToSend;
    }
    const liveIndex = liveIndexDescription(
      describeResp.Table?.GlobalSecondaryIndexes,
      gsi.IndexName
    );
    if (
      gsiImmutableMembersChanged(previousSdk, gsi) &&
      (liveIndex === undefined || gsiImmutableMembersChanged(liveIndex, gsi))
    ) {
      warn(
        `GSI '${maskSecrets(gsi.IndexName ?? '')}' on ${physicalId} changed in a way ` +
          `DynamoDB's ` +
          `UpdateTable cannot express (KeySchema / Projection are immutable on an ` +
          `existing index); left as it is. Recreate the index under a new name to apply the change.`
      );
    }
    // AWS rejects an Update action with nothing but an IndexName.
    if (!update.ProvisionedThroughput && !update.OnDemandThroughput && !update.WarmThroughput) {
      continue;
    }
    const gsiUpdate: GlobalSecondaryIndexUpdate = { Update: update };
    markUnsettled('GlobalSecondaryIndexes');
    // The dynamodb-globaltable integ reads these per-index log lines; keep one for each Delete /
    // Create / Update.
    debug(
      `Sending UpdateTable GlobalSecondaryIndexUpdates Update for index ` +
        `${maskSecrets(gsi.IndexName ?? '')} on ${physicalId}`
    );
    throwIfDeadlineExpired();
    await this.dynamoDBClient.send(
      new UpdateTableCommand({
        TableName: physicalId,
        GlobalSecondaryIndexUpdates: [gsiUpdate],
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
  if (vectorIndexPlan !== undefined) {
    await this.applyVectorIndexUpdates(
      physicalId,
      logicalId,
      vectorIndexPlan,
      properties['AttributeDefinitions'] as AttributeDefinition[] | undefined,
      maskSecrets
    );
  }
  if (!deepEqual(properties['WarmThroughput'], previousProperties['WarmThroughput'])) {
    const warmCoercion = coerceWarmThroughput(properties['WarmThroughput']);
    const warmToSend = this.tableWarmThroughputForSend(
      warmCoercion.spec,
      describeResp.Table?.WarmThroughput,
      logicalId,
      physicalId,
      maskSecrets
    );
    if (warmToSend) {
      markUnsettled('WarmThroughput');
      await this.dynamoDBClient.send(
        new UpdateTableCommand({ TableName: physicalId, WarmThroughput: warmToSend })
      );
      await this.waitForTableActiveAfterUpdate(
        physicalId,
        logicalId,
        undefined,
        undefined,
        maskSecrets
      );
    }
  }
  // Run after the GSI diff and don't diff-gate, or missing targets never backfill. Skip on an
  // unusable GSI list unless new billing is PAY_PER_REQUEST.
  const skipAutoScalingForUnusableGsi = desiredGsiUnusable && newBilling !== 'PAY_PER_REQUEST';
  const autoScalingMeaningfulForIndexes =
    (newBilling === 'PROVISIONED' || oldBilling === 'PROVISIONED') &&
    !skipAutoScalingForUnusableGsi;
  if (skipAutoScalingForUnusableGsi && oldBilling === 'PROVISIONED') {
    warn(
      `AWS::DynamoDB::GlobalTable ${logicalId}: skipping the auto-scaling target ` +
        `reconcile because the GlobalSecondaryIndexes block is unusable — the ` +
        `per-index targets are derived from it, so reconciling would deregister ` +
        `the live indexes' scalable targets. Existing targets are left untouched.`
    );
  }
  const indexesReady =
    !desiredGsiUnusable &&
    (await sendNewIndexReads.call(this, {
      properties,
      previousProperties,
      physicalId,
      logicalId,
      maskSecrets,
      currentRegion,
      newBilling,
      unlistedRegions: unlisted,
      context,
      describeResp,
      ownReads,
      created: new Set(gsiDiff.added.flatMap((index) => index.IndexName ?? [])),
    }));
  if (autoScalingMeaningfulForIndexes) {
    // A new GSI can still be CREATING while the table is ACTIVE; application-autoscaling rejects
    // targets on it.
    if (gsiDiff.added.length > 0 && !indexesReady) {
      await this.waitForIndexesActive(physicalId, logicalId, { maskSecrets });
    }
    await this.reconcileAutoScalingTargets(
      physicalId,
      collectAutoScalingTargets(previousProperties, currentRegion),
      newBilling === 'PAY_PER_REQUEST' ? [] : collectAutoScalingTargets(properties, currentRegion),
      currentRegion,
      autoScalingApplied,
      maskSecrets
    );
  }
  await this.applyReplicaIndexInsights(
    physicalId,
    logicalId,
    currentRegion,
    withoutReplicasIn(unlisted, properties),
    previousProperties,
    addedReplicaRegions,
    replicaKeepOnRemoval,
    context?.replayingState === true || context?.desiredFromAwsReadback === true,
    warn,
    maskSecrets
  );
  if (
    !deepEqual(properties['TimeToLiveSpecification'], previousProperties['TimeToLiveSpecification'])
  ) {
    const sendTtl = async (cmd: UpdateTimeToLiveCommand): Promise<void> => {
      try {
        await sendTtlWaitingOutRateLimit(() => this.dynamoDBClient.send(cmd), {
          what: maskSecrets(`DynamoDB TimeToLive rate-limit wait on ${physicalId}`),
          announce: () =>
            this.logger.info(
              maskSecrets(
                `DynamoDB global table ${logicalId}: TimeToLive was changed recently, and AWS ` +
                  `refuses another change until its rate-limit interval passes (up to about ` +
                  `an hour). Retrying every minute, like CloudFormation, within the resource timeout.`
              )
            ),
        });
      } catch (ttlErr) {
        const msg = describeAwsFailure(ttlErr).detail;
        if (cmd.input.TimeToLiveSpecification?.Enabled === false && isTtlAlreadyDisabled(msg)) {
          this.logger.debug(maskSecrets(`TimeToLive already disabled on ${physicalId}`));
          return;
        }
        if (cmd.input.TimeToLiveSpecification?.Enabled === true && isTtlAlreadyEnabled(msg)) {
          this.logger.debug(maskSecrets(`TimeToLive already enabled on ${physicalId}`));
          return;
        }
        if (isTtlRateLimited(msg)) {
          throw this.wrapMaskedError(
            log,
            ttlErr,
            (text) =>
              new ProvisioningError(
                `AWS rejected TimeToLive update on ${log.value(physicalId)}: ${sentence(text)} ` +
                  `AWS rate-limits TTL changes per table, and kept refusing until the resource ` +
                  `timeout ran out; redeploy once the interval has passed (up to about an hour), ` +
                  `or raise --resource-timeout.`,
                resourceType,
                logicalId,
                physicalId,
                ttlErr instanceof Error ? ttlErr : undefined
              )
          );
        }
        throw ttlErr;
      }
    };
    // UpdateTimeToLive needs an AttributeName even to disable: use the recorded enabled one, else
    // the live one.
    const ttlPlan = planTimeToLive(
      properties['TimeToLiveSpecification'],
      previousProperties['TimeToLiveSpecification'],
      'update'
    );
    const unsendableEnable = ttlEnableWithoutNameRefusal(
      properties['TimeToLiveSpecification'],
      'AWS::DynamoDB::GlobalTable TimeToLiveSpecification'
    );
    if (unsendableEnable !== undefined) {
      warn(`${logicalId}: ${unsendableEnable}. TimeToLive was left as it is.`);
    }
    let ttlTarget: { enabled: boolean; attributeName: string } | undefined;
    if (ttlPlan.kind === 'enable' || ttlPlan.kind === 'disable') {
      ttlTarget = { enabled: ttlPlan.kind === 'enable', attributeName: ttlPlan.attributeName };
    } else if (ttlPlan.kind === 'disable-live') {
      let live: TimeToLiveDescription | undefined;
      await this.retrySettlingRefusal(
        async () => {
          live = (
            await this.dynamoDBClient.send(new DescribeTimeToLiveCommand({ TableName: physicalId }))
          ).TimeToLiveDescription;
        },
        `TimeToLive read on ${physicalId}`,
        maskSecrets
      );
      const status = live?.TimeToLiveStatus;
      if ((status === 'ENABLED' || status === 'ENABLING') && live?.AttributeName) {
        ttlTarget = { enabled: false, attributeName: live.AttributeName };
      }
    }
    if (ttlTarget) {
      markUnsettled('TimeToLiveSpecification');
      await sendTtl(
        new UpdateTimeToLiveCommand({
          TableName: physicalId,
          TimeToLiveSpecification: {
            Enabled: ttlTarget.enabled,
            AttributeName: ttlTarget.attributeName,
          },
        })
      );
    }
  }
  const finalDescribe = await this.dynamoDBClient.send(
    new DescribeTableCommand({ TableName: physicalId })
  );
  // This update never sends the stream, so record the implied one only when the live table
  // confirms it.
  const impliedStream = replicationImpliedStreamSpecification(properties);
  const liveStream = finalDescribe.Table?.StreamSpecification;
  if (
    impliedStream &&
    liveStream?.StreamEnabled === true &&
    liveStream.StreamViewType === impliedStream.StreamViewType
  ) {
    effectiveProperties = {
      ...(effectiveProperties ?? properties),
      [STREAM_SPECIFICATION_KEY]: impliedStream,
    };
  }
  return {
    physicalId,
    wasReplaced: false,
    attributes: {
      Arn: finalDescribe.Table?.TableArn,
      TableId: finalDescribe.Table?.TableId,
      StreamArn: finalDescribe.Table?.LatestStreamArn,
      TableName: physicalId,
    },
    ...(effectiveProperties && { effectiveProperties }),
  };
}

function liveIndexDescription(
  live: readonly GlobalSecondaryIndexDescription[] | undefined,
  name: string
): GlobalSecondaryIndexDescription | undefined {
  return live?.find((index) => index.IndexName === name);
}
