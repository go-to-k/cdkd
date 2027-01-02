import { DescribeTableCommand, type TableDescription } from '@aws-sdk/client-dynamodb';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { withoutRefusedEmptyLists } from '../../refused-empty-lists.js';
import { requireConfigString } from '../../config-shape.js';
import type { ResourceUpdateResult, UpdateContext, SecretMasker } from '../../../types/resource.js';
import { clearTagWrites, isDynamoDBTableArnIn } from '../../tags-own-write-baseline.js';
import { hasUpdatingTableIndex } from '../../dynamodb-index-busy-delete.js';
import { guardIndexReplacements } from '../../dynamodb-index-names.js';
import { planVectorIndexUpdates, vectorIndexesShapeDetail } from '../../dynamodb-vector-indexes.js';
import type { DynamoDBTableProvider } from '../dynamodb-table-provider.js';
import { hasUsableTableCapacity } from './capacity.js';
import { localSecondaryIndexesKey } from './indexes.js';
import {
  BILLING_FLIP_ACTIVE_WAIT_ATTEMPTS,
  hasUsableDeclaredCapacity,
  maskLeafValue,
} from './table-helpers.js';
import { refuseIndexCeilingsUnderProvisioned, refuseUnsendableUpdate } from './update-preflight.js';
import { applyBillingModeUpdate, applyThroughputUpdates } from './update-billing.js';
import { notePartsPlanned } from '../../tag-sends.js';
import {
  applyIndexUpdates,
  applySseAndDeletionProtectionUpdates,
  applyStreamSpecificationUpdate,
} from './update-settings.js';

export async function update(
  this: DynamoDBTableProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  notePartsPlanned();
  const region = await this.dynamoDBClient.config.region().catch(() => undefined);
  clearTagWrites('AWS::DynamoDB::Table', (arn) =>
    region === undefined
      ? isDynamoDBTableArnIn(arn, physicalId, new Set([arn.split(':')[3] ?? '']))
      : isDynamoDBTableArnIn(arn, physicalId, new Set([region]))
  );
  // Mark each key unsettled before the call that changes it, so a later failure lets the next
  // deploy converge it.
  const markUnsettled = (key: string): void => context?.markUnsettled?.(key);
  // Log only via these masked sinks. Also mask raw values one by one: whole-message masking skips
  // secrets shorter than 4 chars.
  const maskSecrets: SecretMasker = context?.maskSecrets ?? ((text) => text);
  const warn = (message: string): void => this.logger.warn(maskSecrets(message));
  const original = properties;
  properties = guardIndexReplacements(
    properties,
    previousProperties,
    context,
    resourceType,
    logicalId,
    physicalId,
    warn
  );
  const debug = (message: string): void => this.logger.debug(maskSecrets(message));
  debug(`Updating DynamoDB table ${logicalId}: ${maskSecrets(physicalId)}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

  try {
    const { deletionProtectionChanged, sseChanged, sseRefusal } = refuseUnsendableUpdate.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context,
      maskSecrets
    );

    const readTable = async (): Promise<TableDescription | undefined> =>
      (await this.dynamoDBClient.send(new DescribeTableCommand({ TableName: physicalId }))).Table;
    let table = await readTable();
    // An earlier attempt can leave the table or an index mid-update: AWS refuses the next change,
    // and the read may still show the old values.
    if (table?.TableStatus === 'UPDATING' || hasUpdatingTableIndex(table)) {
      await this.waitForTableActiveAfterUpdate(
        physicalId,
        maskSecrets,
        BILLING_FLIP_ACTIVE_WAIT_ATTEMPTS
      );
      table = await readTable();
    }

    // LSIs cannot change in place: refuse before any mutating call unless the live table already
    // matches. State-borne callers only warn.
    const desiredLsiKey = localSecondaryIndexesKey(properties['LocalSecondaryIndexes']);
    if (
      desiredLsiKey !== localSecondaryIndexesKey(previousProperties['LocalSecondaryIndexes']) &&
      (table === undefined ||
        desiredLsiKey !== localSecondaryIndexesKey(table.LocalSecondaryIndexes))
    ) {
      const lsiMessage =
        `AWS::DynamoDB::Table ${logicalId}: LocalSecondaryIndexes changed, but DynamoDB ` +
        `cannot add, remove or modify a local secondary index on an existing table, and ` +
        `CloudFormation fails the same update rather than replacing the table`;
      if (context?.replayingState !== true && context?.desiredFromAwsReadback !== true) {
        throw new ProvisioningError(
          `${lsiMessage}. Nothing was applied to the table; revert the LocalSecondaryIndexes ` +
            `change, or create a new table under a new logical ID (a new table starts empty)`,
          resourceType,
          logicalId,
          physicalId
        );
      }
      warn(`${lsiMessage}; the LocalSecondaryIndexes change was not applied`);
    }

    // VectorIndexes have no in-place modify. An unreadable list reads as empty and would delete
    // every index, so it gets no plan.
    const vectorIndexesChanged =
      JSON.stringify(properties['VectorIndexes']) !==
      JSON.stringify(previousProperties['VectorIndexes']);
    const vectorIndexShape = vectorIndexesChanged
      ? vectorIndexesShapeDetail(properties['VectorIndexes'])
      : undefined;
    if (vectorIndexShape !== undefined) {
      const shapeMessage = `AWS::DynamoDB::Table ${logicalId}: ${vectorIndexShape}`;
      if (context?.replayingState !== true && context?.desiredFromAwsReadback !== true) {
        throw new ProvisioningError(
          `${maskSecrets(shapeMessage)}. Nothing was applied to the table; fix the template value`,
          resourceType,
          logicalId,
          physicalId
        );
      }
      warn(`${shapeMessage}; the VectorIndexes change was not applied`);
    }
    const vectorIndexPlan =
      vectorIndexesChanged && vectorIndexShape === undefined
        ? planVectorIndexUpdates(
            previousProperties['VectorIndexes'],
            withoutRefusedEmptyLists(resourceType, properties, 'update')['VectorIndexes'],
            table?.VectorIndexes ?? (table === undefined ? undefined : [])
          )
        : undefined;
    if (vectorIndexPlan !== undefined && vectorIndexPlan.changed.length > 0) {
      const vectorMessage =
        `AWS::DynamoDB::Table ${logicalId}: VectorIndexes ` +
        `${vectorIndexPlan.changed.map((n) => maskSecrets(n)).join(', ')} changed definition, which DynamoDB cannot ` +
        `modify in place`;
      if (context?.replayingState !== true && context?.desiredFromAwsReadback !== true) {
        throw new ProvisioningError(
          `${maskSecrets(vectorMessage)}. Nothing was applied to the table; rename the index ` +
            `(so it is dropped and re-created) or revert the change`,
          resourceType,
          logicalId,
          physicalId
        );
      }
      warn(`${vectorMessage}; that change was not applied`);
    }

    let latestStreamArn = table?.LatestStreamArn;

    // One UpdateTable covers billing and class. Send TableClass only on a real change (AWS rejects
    // a re-assert); absent means STANDARD.
    const normalizeTableClass = (v: unknown): 'STANDARD' | 'STANDARD_INFREQUENT_ACCESS' =>
      typeof v === 'string' && v.length > 0
        ? (v as 'STANDARD' | 'STANDARD_INFREQUENT_ACCESS')
        : 'STANDARD';
    const tableClassChanged =
      normalizeTableClass(properties['TableClass']) !==
      normalizeTableClass(previousProperties['TableClass']);
    // Warn, don't throw: rollback replays state. Unusable desired mode keeps the previous one (no
    // re-pricing); absent means PROVISIONED, as CloudFormation resets it.
    const liveBillingMode = (table?.BillingModeSummary?.BillingMode ?? 'PROVISIONED') as
      | 'PROVISIONED'
      | 'PAY_PER_REQUEST';
    const recordedPrevBillingMode = previousProperties['BillingMode'];
    const recordedPrevBillingModeUsable =
      recordedPrevBillingMode === undefined ||
      (typeof recordedPrevBillingMode === 'string' && recordedPrevBillingMode.trim() !== '');
    const prevBillingMode = (
      recordedPrevBillingModeUsable
        ? ((recordedPrevBillingMode as string | undefined) ??
          // Absent previous with an explicit desired mode uses the LIVE mode; the type default
          // could suppress a real flip.
          (properties['BillingMode'] !== undefined ? liveBillingMode : 'PROVISIONED'))
        : liveBillingMode
    ) as 'PROVISIONED' | 'PAY_PER_REQUEST';
    if (!recordedPrevBillingModeUsable) {
      warn(
        `AWS::DynamoDB::Table ${logicalId}: the recorded previous BillingMode is ` +
          // Secrecy: mask leaf by leaf before JSON.stringify, whose escaping hides secrets from
          // the sink.
          `unusable (${JSON.stringify(
            maskLeafValue(recordedPrevBillingMode, maskSecrets)
          )}) — using the table's ` +
          `actual billing mode (${prevBillingMode}) as the comparison baseline for ` +
          `this update so a corrected template does not issue a same-mode UpdateTable.`
      );
    }
    let billingModeUnusable = false;
    const requestedBillingMode =
      properties['BillingMode'] === undefined
        ? 'PROVISIONED'
        : requireConfigString(
            properties['BillingMode'],
            'PROVISIONED',
            'AWS::DynamoDB::Table BillingMode',
            {
              onUnusable: (message) => {
                billingModeUnusable = true;
                warn(
                  `AWS::DynamoDB::Table ${logicalId}: ${message} The mode this update ` +
                    `compared against (${prevBillingMode}) is kept rather than flipped to ` +
                    `the default.`
                );
              },
            }
          );
    const billingMode = billingModeUnusable
      ? prevBillingMode
      : (requestedBillingMode as 'PROVISIONED' | 'PAY_PER_REQUEST');
    const billingOrThroughputChanged =
      billingMode !== prevBillingMode ||
      JSON.stringify(properties['ProvisionedThroughput']) !==
        JSON.stringify(previousProperties['ProvisionedThroughput']);
    // Refuse before any call (skipping would record an unsent ceiling in state). Check live mode
    // too, but only when a billing/throughput change is sent.
    if (
      billingOrThroughputChanged &&
      billingMode === 'PROVISIONED' &&
      (prevBillingMode === 'PAY_PER_REQUEST' || liveBillingMode === 'PAY_PER_REQUEST') &&
      properties['OnDemandThroughput'] !== undefined
    ) {
      const absentNote =
        properties['BillingMode'] === undefined
          ? ' (BillingMode is absent from the template, which CloudFormation resets to PROVISIONED)'
          : '';
      throw new ProvisioningError(
        `AWS::DynamoDB::Table ${logicalId}: the template flips BillingMode to ` +
          `PROVISIONED${absentNote} while still declaring OnDemandThroughput, which AWS ` +
          `accepts only on a PAY_PER_REQUEST table. No BillingMode flip and no index ` +
          `change were applied. Remove ` +
          `OnDemandThroughput, or keep BillingMode: PAY_PER_REQUEST.`,
        resourceType,
        logicalId
      );
    }
    // Use the mode AWS will actually have: billingMode is sent only when
    // billingOrThroughputChanged, else the live mode stays.
    const effectiveBillingMode = billingOrThroughputChanged ? billingMode : liveBillingMode;
    refuseIndexCeilingsUnderProvisioned.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      context,
      maskSecrets,
      warn,
      billingOrThroughputChanged,
      effectiveBillingMode
    );
    // Tag diff is the first mutating call: keep it after every refusal.
    if (table?.TableArn) {
      await this.applyTagDiff(
        table.TableArn,
        resourceType,
        logicalId,
        previousProperties['Tags'],
        properties['Tags'],
        {
          forceUpsert: context?.unsettledProperties?.has('Tags') === true,
          beforeWrite: () => markUnsettled('Tags'),
          afterAdded: (keys) => {
            if (keys.length > 0) context?.markAttempted?.('Tags', keys);
          },
        }
      );
    }

    const liveIndexes = table?.GlobalSecondaryIndexes ?? [];
    const desiredIndexByName = new Map<string, Record<string, unknown>>();
    for (const entry of Array.isArray(properties['GlobalSecondaryIndexes'])
      ? (properties['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>)
      : []) {
      const name = entry?.['IndexName'];
      if (typeof name === 'string') desiredIndexByName.set(name, entry);
    }

    // A flip to PROVISIONED needs throughput for every LIVE index, so GSIs removed in this deploy
    // must be deleted before the flip.
    const preFlipDeletedIndexNames = new Set<string>();
    // A non-array desired value reads as empty and would delete every live index.
    const desiredIndexesUnusable =
      properties['GlobalSecondaryIndexes'] != null &&
      !Array.isArray(properties['GlobalSecondaryIndexes']);
    if (
      billingOrThroughputChanged &&
      billingMode === 'PROVISIONED' &&
      liveBillingMode === 'PAY_PER_REQUEST' &&
      liveIndexes.length > 0 &&
      !desiredIndexesUnusable
    ) {
      // Delete only indexes cdkd previously recorded, never out-of-band ones.
      const previousIndexNames = new Set(
        (Array.isArray(previousProperties['GlobalSecondaryIndexes'])
          ? (previousProperties['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>)
          : []
        )
          .map((entry) => entry?.['IndexName'])
          .filter((name): name is string => typeof name === 'string')
      );
      const removable: string[] = [];
      const remainingWithoutCapacity: string[] = [];
      for (const live of liveIndexes) {
        const indexName = live.IndexName;
        if (typeof indexName !== 'string') continue;
        if (!desiredIndexByName.has(indexName)) {
          if (previousIndexNames.has(indexName)) removable.push(indexName);
          else remainingWithoutCapacity.push(indexName);
          continue;
        }
        if (!hasUsableDeclaredCapacity(desiredIndexByName.get(indexName))) {
          remainingWithoutCapacity.push(indexName);
        }
      }
      // A delete cannot be undone: skip it if the flip is already bound to fail (index or table
      // capacity unusable).
      const tableCapacityUnusable = !hasUsableTableCapacity(properties['ProvisionedThroughput']);
      if (removable.length > 0 && (remainingWithoutCapacity.length > 0 || tableCapacityUnusable)) {
        const reasons: string[] = [];
        if (remainingWithoutCapacity.length > 0) {
          reasons.push(
            `index(es) ${remainingWithoutCapacity.join(', ')} stay live and declare no usable ` +
              `per-index ProvisionedThroughput (both ReadCapacityUnits and WriteCapacityUnits ` +
              `are required there)`
          );
        }
        if (tableCapacityUnusable) {
          reasons.push(`the template declares no usable table-level ProvisionedThroughput`);
        }
        warn(
          `AWS::DynamoDB::Table ${logicalId}: this deploy removes global secondary index(es) ` +
            `${removable.map((n) => maskSecrets(n)).join(', ')} and flips BillingMode to ` +
            `PROVISIONED. The removal would ` +
            `normally be applied BEFORE the flip, but ${reasons.join(' and ')}, so AWS rejects ` +
            `the flip either way. Nothing was removed.`
        );
      } else if (removable.length > 0) {
        debug(
          `Deleting GSI(s) ${removable.join(', ')} on DynamoDB table ${physicalId} before the ` +
            `BillingMode flip to PROVISIONED`
        );
        markUnsettled('GlobalSecondaryIndexes');
        await this.runGsiOps(
          physicalId,
          removable.map((name) => ({ Delete: { IndexName: name } })),
          undefined,
          maskSecrets
        );
        for (const name of removable) preFlipDeletedIndexNames.add(name);
      }
    }

    // applyGsiUpdates skips deleting non-live indexes: state is written only on success, so a
    // retry can name an already deleted one.
    const currentLiveIndexNames = table
      ? new Set(
          liveIndexes
            .map((live) => live.IndexName)
            .filter((name): name is string => typeof name === 'string')
            .filter((name) => !preFlipDeletedIndexNames.has(name))
        )
      : undefined;

    const currentLiveIndexByName = table
      ? new Map(
          liveIndexes
            .filter(
              (live): live is typeof live & { IndexName: string } =>
                typeof live.IndexName === 'string'
            )
            .filter((live) => !preFlipDeletedIndexNames.has(live.IndexName))
            .map((live) => [live.IndexName, live] as const)
        )
      : undefined;

    // DescribeTable reports {0, 0} index throughput on PAY_PER_REQUEST tables, so compare capacity
    // only when live mode is PROVISIONED.
    const liveCapacityComparable = liveBillingMode === 'PROVISIONED';

    // AWS rejects a no-op capacity change, so applyGsiUpdates must not re-send what the billing
    // flip delivered.
    const gsiHandledByBillingFlip = new Set<string>();
    await applyBillingModeUpdate.call(
      this,
      logicalId,
      physicalId,
      properties,
      previousProperties,
      markUnsettled,
      maskSecrets,
      warn,
      normalizeTableClass,
      tableClassChanged,
      liveBillingMode,
      prevBillingMode,
      billingMode,
      billingOrThroughputChanged,
      liveIndexes,
      desiredIndexByName,
      preFlipDeletedIndexNames,
      gsiHandledByBillingFlip,
      table
    );

    await applyThroughputUpdates.call(
      this,
      logicalId,
      physicalId,
      properties,
      previousProperties,
      markUnsettled,
      maskSecrets,
      debug,
      table,
      effectiveBillingMode
    );

    await applySseAndDeletionProtectionUpdates.call(
      this,
      logicalId,
      physicalId,
      properties,
      previousProperties,
      markUnsettled,
      maskSecrets,
      warn,
      debug,
      deletionProtectionChanged,
      sseChanged,
      sseRefusal,
      table
    );

    latestStreamArn = await applyStreamSpecificationUpdate.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      markUnsettled,
      maskSecrets,
      table,
      latestStreamArn
    );

    await applyIndexUpdates.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context,
      markUnsettled,
      maskSecrets,
      table,
      vectorIndexPlan,
      effectiveBillingMode,
      currentLiveIndexNames,
      currentLiveIndexByName,
      liveCapacityComparable,
      gsiHandledByBillingFlip
    );

    return {
      physicalId,
      wasReplaced: false,
      ...(properties !== original ? { effectiveProperties: properties } : {}),
      attributes: {
        Arn: table?.TableArn,
        TableId: table?.TableId,
        StreamArn: latestStreamArn,
        TableName: physicalId,
      },
    };
  } catch (error) {
    if (error instanceof ProvisioningError) {
      throw error;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update DynamoDB table ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}
