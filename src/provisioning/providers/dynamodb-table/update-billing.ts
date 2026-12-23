import {
  UpdateTableCommand,
  type UpdateTableCommandInput,
  type GlobalSecondaryIndexUpdate,
  type OnDemandThroughput,
  type GlobalSecondaryIndexDescription,
  type TableDescription,
} from '@aws-sdk/client-dynamodb';
import type { SecretMasker } from '../../../types/resource.js';
import type { DynamoDBTableProvider } from '../dynamodb-table-provider.js';
import {
  ON_DEMAND_LIMIT_RESET,
  onDemandCeilingRemovals,
  tableCapacityForSend,
  withOnDemandCeilingRemovals,
} from './capacity.js';
import {
  BILLING_FLIP_ACTIVE_WAIT_ATTEMPTS,
  TABLE_ACTIVE_WAIT_ATTEMPTS,
  readCapacityNumber,
} from './table-helpers.js';

export async function applyBillingModeUpdate(
  this: DynamoDBTableProvider,
  logicalId: string,
  physicalId: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  markUnsettled: (key: string) => void,
  maskSecrets: SecretMasker,
  warn: (message: string) => void,
  normalizeTableClass: (v: unknown) => 'STANDARD' | 'STANDARD_INFREQUENT_ACCESS',
  tableClassChanged: boolean,
  liveBillingMode: 'PROVISIONED' | 'PAY_PER_REQUEST',
  prevBillingMode: 'PROVISIONED' | 'PAY_PER_REQUEST',
  billingMode: 'PROVISIONED' | 'PAY_PER_REQUEST',
  billingOrThroughputChanged: boolean,
  liveIndexes: GlobalSecondaryIndexDescription[],
  desiredIndexByName: Map<string, Record<string, unknown>>,
  preFlipDeletedIndexNames: Set<string>,
  gsiHandledByBillingFlip: Set<string>,
  liveTable: TableDescription | undefined
): Promise<void> {
  // TableClass must be the only change in its UpdateTable; AWS rejects re-sending throughput
  // already live.
  const sendBilling =
    billingOrThroughputChanged &&
    !billingChangeAlreadyLive(properties, billingMode, liveBillingMode, liveTable);
  const desiredTableClass = normalizeTableClass(properties['TableClass']);
  const tableClassInput: UpdateTableCommandInput | undefined =
    tableClassChanged &&
    !(
      liveTable !== undefined &&
      (liveTable.TableClassSummary?.TableClass ?? 'STANDARD') === desiredTableClass
    )
      ? { TableName: physicalId, TableClass: desiredTableClass }
      : undefined;
  if (sendBilling || tableClassInput !== undefined) {
    const updateInput: UpdateTableCommandInput = { TableName: physicalId };
    if (sendBilling) {
      updateInput.BillingMode = billingMode;
    }
    if (sendBilling && billingMode !== 'PAY_PER_REQUEST' && properties['ProvisionedThroughput']) {
      const pt = properties['ProvisionedThroughput'] as Record<string, unknown>;
      const onUnusable = (member: string, raw: unknown): void =>
        this.warnUnusableProvisionedCapacity(
          `AWS::DynamoDB::Table ${logicalId}`,
          member,
          raw,
          maskSecrets
        );
      updateInput.ProvisionedThroughput = {
        ReadCapacityUnits: tableCapacityForSend(pt, 'ReadCapacityUnits', onUnusable),
        WriteCapacityUnits: tableCapacityForSend(pt, 'WriteCapacityUnits', onUnusable),
      };
    }
    // A flip to PROVISIONED needs every live GSI's throughput in the same UpdateTable; skip
    // just-deleted ones.
    const flipLiveIndexes = liveIndexes.filter(
      (live) => typeof live.IndexName !== 'string' || !preFlipDeletedIndexNames.has(live.IndexName)
    );
    if (
      sendBilling &&
      billingMode === 'PROVISIONED' &&
      liveBillingMode === 'PAY_PER_REQUEST' &&
      flipLiveIndexes.length > 0
    ) {
      const indexUpdates: GlobalSecondaryIndexUpdate[] = [];
      const unspecified: string[] = [];
      for (const live of flipLiveIndexes) {
        const indexName = live.IndexName;
        if (typeof indexName !== 'string') continue;
        const declared = desiredIndexByName.get(indexName)?.['ProvisionedThroughput'];
        const read = readCapacityNumber(declared, 'ReadCapacityUnits');
        const write = readCapacityNumber(declared, 'WriteCapacityUnits');
        if (read === undefined || write === undefined) {
          unspecified.push(indexName);
          continue;
        }
        indexUpdates.push({
          Update: {
            IndexName: indexName,
            ProvisionedThroughput: { ReadCapacityUnits: read, WriteCapacityUnits: write },
          },
        });
        gsiHandledByBillingFlip.add(indexName);
      }
      if (indexUpdates.length > 0) {
        updateInput.GlobalSecondaryIndexUpdates = indexUpdates;
      }
      if (unspecified.length > 0) {
        warn(
          `AWS::DynamoDB::Table ${logicalId}: flipping BillingMode to PROVISIONED, but the ` +
            `template declares no usable ProvisionedThroughput for live index(es) ` +
            `${unspecified.map((n) => maskSecrets(n)).join(', ')}. AWS requires per-index ` +
            `capacity in the same ` +
            `UpdateTable and will reject the flip naming them. Declare ` +
            `GlobalSecondaryIndexes[].ProvisionedThroughput (both ReadCapacityUnits and ` +
            `WriteCapacityUnits) for each. An index this deploy REMOVES is deleted BEFORE ` +
            `the flip automatically, so a name here is one the template still ` +
            `keeps, one that exists in AWS but in neither the template nor cdkd state ` +
            `(created out of band), or one whose pre-flip removal was skipped for the reason ` +
            `warned above.`
        );
      }
    }
    if (billingMode !== prevBillingMode) markUnsettled('BillingMode');
    if (
      JSON.stringify(properties['ProvisionedThroughput']) !==
      JSON.stringify(previousProperties['ProvisionedThroughput'])
    ) {
      markUnsettled('ProvisionedThroughput');
    }
    if (updateInput.GlobalSecondaryIndexUpdates !== undefined) {
      markUnsettled('GlobalSecondaryIndexes');
    }
    if (!sendBilling && tableClassInput !== undefined) {
      markUnsettled('TableClass');
      await this.dynamoDBClient.send(new UpdateTableCommand(tableClassInput));
      await this.waitForTableActiveAfterUpdate(physicalId, maskSecrets, TABLE_ACTIVE_WAIT_ATTEMPTS);
      return;
    }
    await this.dynamoDBClient.send(new UpdateTableCommand(updateInput));
    // Compare with the live mode; a flip also re-provisions GSIs, which can lag TableStatus
    // ACTIVE.
    if (billingMode !== liveBillingMode) {
      await this.waitForTableAndIndexesActive(physicalId, BILLING_FLIP_ACTIVE_WAIT_ATTEMPTS, {
        maskSecrets,
      });
    } else {
      await this.waitForTableActiveAfterUpdate(physicalId, maskSecrets, TABLE_ACTIVE_WAIT_ATTEMPTS);
    }
    if (tableClassInput !== undefined) {
      markUnsettled('TableClass');
      await this.dynamoDBClient.send(new UpdateTableCommand(tableClassInput));
      await this.waitForTableActiveAfterUpdate(physicalId, maskSecrets, TABLE_ACTIVE_WAIT_ATTEMPTS);
    }
    this.logger.debug(
      `Updated BillingMode/ProvisionedThroughput/TableClass on DynamoDB table ${physicalId}`
    );
  }
}

function billingChangeAlreadyLive(
  properties: Record<string, unknown>,
  billingMode: 'PROVISIONED' | 'PAY_PER_REQUEST',
  liveBillingMode: 'PROVISIONED' | 'PAY_PER_REQUEST',
  liveTable: TableDescription | undefined
): boolean {
  if (liveTable === undefined || liveBillingMode !== billingMode) return false;
  if (billingMode === 'PAY_PER_REQUEST') return true;
  const pt = properties['ProvisionedThroughput'];
  const read = readCapacityNumber(pt, 'ReadCapacityUnits');
  const write = readCapacityNumber(pt, 'WriteCapacityUnits');
  return (
    read !== undefined &&
    write !== undefined &&
    read === liveTable.ProvisionedThroughput?.ReadCapacityUnits &&
    write === liveTable.ProvisionedThroughput?.WriteCapacityUnits
  );
}

export async function applyThroughputUpdates(
  this: DynamoDBTableProvider,
  logicalId: string,
  physicalId: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  markUnsettled: (key: string) => void,
  maskSecrets: SecretMasker,
  debug: (message: string) => void,
  table: TableDescription | undefined,
  effectiveBillingMode: 'PROVISIONED' | 'PAY_PER_REQUEST'
): Promise<void> {
  // Compare raw on purpose: coercing could make a malformed value compare equal and silence its
  // warning.
  if (
    JSON.stringify(properties['OnDemandThroughput']) !==
    JSON.stringify(previousProperties['OnDemandThroughput'])
  ) {
    const ceilingRemovals = onDemandCeilingRemovals(
      properties['OnDemandThroughput'],
      previousProperties['OnDemandThroughput'],
      table?.OnDemandThroughput,
      effectiveBillingMode === 'PAY_PER_REQUEST'
    );
    if (properties['OnDemandThroughput'] || ceilingRemovals.length > 0) {
      const declaredForSend = properties['OnDemandThroughput']
        ? this.coerceOnDemandCeilingsForSend(
            `AWS::DynamoDB::Table ${logicalId}`,
            properties['OnDemandThroughput'],
            maskSecrets
          )
        : {};
      if (ceilingRemovals.length > 0) {
        debug(
          `AWS::DynamoDB::Table ${logicalId}: removing the OnDemandThroughput ` +
            `${ceilingRemovals.join(' / ')} the template no longer declares (sending ` +
            `${ON_DEMAND_LIMIT_RESET}, DynamoDB's reset sentinel)`
        );
      }
      markUnsettled('OnDemandThroughput');
      await this.dynamoDBClient.send(
        new UpdateTableCommand({
          TableName: physicalId,
          OnDemandThroughput: withOnDemandCeilingRemovals(
            declaredForSend,
            ceilingRemovals
          ) as OnDemandThroughput,
        })
      );
      await this.waitForTableActiveAfterUpdate(physicalId, maskSecrets);
      this.logger.debug(`Updated OnDemandThroughput on DynamoDB table ${physicalId}`);
    }
  }

  // Removing WarmThroughput is deliberately a no-op: AWS keeps the last-set value.
  if (
    JSON.stringify(properties['WarmThroughput']) !==
    JSON.stringify(previousProperties['WarmThroughput'])
  ) {
    this.warnRefusedWarmThroughput(
      `AWS::DynamoDB::Table ${logicalId}`,
      properties['WarmThroughput'],
      maskSecrets
    );
    // Gate on the coerced value that is actually sent, or a WarmThroughput decrease can slip
    // through.
    const warmThroughputToSend = this.coerceWarmThroughputForSend(
      `AWS::DynamoDB::Table ${logicalId}`,
      properties['WarmThroughput'],
      maskSecrets
    );
    if (
      warmThroughputToSend !== undefined &&
      // No effectiveProperties on a skipped decrease: recording AWS's value would hide the drift.
      !this.skipWarmThroughputDecrease(
        logicalId,
        physicalId,
        warmThroughputToSend,
        table?.WarmThroughput,
        maskSecrets
      )
    ) {
      markUnsettled('WarmThroughput');
      await this.dynamoDBClient.send(
        new UpdateTableCommand({ TableName: physicalId, WarmThroughput: warmThroughputToSend })
      );
      await this.waitForTableActiveAfterUpdate(physicalId, maskSecrets);
      this.logger.debug(`Updated WarmThroughput on DynamoDB table ${physicalId}`);
    }
  }
}
