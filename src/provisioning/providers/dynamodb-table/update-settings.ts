import {
  UpdateTableCommand,
  type AttributeDefinition,
  type GlobalSecondaryIndex,
  type StreamSpecification,
  type GlobalSecondaryIndexDescription,
  type TableDescription,
} from '@aws-sdk/client-dynamodb';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import type { UpdateContext, SecretMasker } from '../../../types/resource.js';
import type { VectorIndexPlan } from '../../dynamodb-vector-indexes.js';
import type { DynamoDBTableProvider } from '../dynamodb-table-provider.js';
import { sseSpecificationToSend } from './table-helpers.js';
import { withoutRefusedEmptyLists } from '../../refused-empty-lists.js';

export async function applySseAndDeletionProtectionUpdates(
  this: DynamoDBTableProvider,
  logicalId: string,
  physicalId: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  markUnsettled: (key: string) => void,
  maskSecrets: SecretMasker,
  warn: (message: string) => void,
  debug: (message: string) => void,
  deletionProtectionChanged: boolean,
  sseChanged: boolean,
  sseRefusal: string | undefined,
  table: TableDescription | undefined
): Promise<void> {
  if (sseRefusal !== undefined) {
    warn(`${sseRefusal}, so the table's encryption was left as it is`);
  } else if (sseChanged) {
    let liveTable = table;
    const liveSseStatus = table?.SSEDescription?.Status;
    if (
      liveSseStatus === 'UPDATING' ||
      liveSseStatus === 'ENABLING' ||
      liveSseStatus === 'DISABLING'
    ) {
      liveTable = await this.waitForTableSseSettled(physicalId, maskSecrets);
    }
    const mappedUpdate = sseSpecificationToSend(
      properties['SSESpecification'],
      previousProperties['SSESpecification'],
      liveTable?.SSEDescription,
      liveTable !== undefined
    );
    // DynamoDB rejects a KMSMasterKeyId without SSEType KMS.
    const sseUpdate =
      mappedUpdate?.Enabled === true &&
      mappedUpdate.KMSMasterKeyId !== undefined &&
      mappedUpdate.SSEType === undefined
        ? { ...mappedUpdate, SSEType: 'KMS' as const }
        : mappedUpdate;
    if (sseUpdate !== undefined) {
      markUnsettled('SSESpecification');
      await this.dynamoDBClient.send(
        new UpdateTableCommand({ TableName: physicalId, SSESpecification: sseUpdate })
      );
      await this.waitForTableSseSettled(physicalId, maskSecrets);
      debug(
        `Updated SSESpecification on DynamoDB table ${physicalId}` +
          (properties['SSESpecification'] === undefined
            ? ' (removed: reset to the AWS owned key)'
            : '')
      );
    }
  }

  // A removed DeletionProtectionEnabled means false, as in CloudFormation.
  if (deletionProtectionChanged) {
    const rawDeletionProtection = properties['DeletionProtectionEnabled'];
    const desiredDeletionProtection =
      rawDeletionProtection === undefined ? false : coerceCfnBoolean(rawDeletionProtection);
    if (desiredDeletionProtection === undefined) {
      warn(
        `AWS::DynamoDB::Table ${logicalId}: DeletionProtectionEnabled is not a boolean, so ` +
          `it was not applied`
      );
    } else if (table?.DeletionProtectionEnabled !== desiredDeletionProtection) {
      markUnsettled('DeletionProtectionEnabled');
      await this.dynamoDBClient.send(
        new UpdateTableCommand({
          TableName: physicalId,
          DeletionProtectionEnabled: desiredDeletionProtection,
        })
      );
      await this.waitForTableActiveAfterUpdate(physicalId, maskSecrets);
      debug(
        `Set DeletionProtectionEnabled=${desiredDeletionProtection} on DynamoDB table ${physicalId}`
      );
    }
  }
}

export async function applyStreamSpecificationUpdate(
  this: DynamoDBTableProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  markUnsettled: (key: string) => void,
  maskSecrets: SecretMasker,
  table: TableDescription | undefined,
  latestStreamArn: string | undefined
): Promise<string | undefined> {
  // AWS rejects a StreamViewType change on an enabled stream (disable, wait for ACTIVE, re-enable)
  // and enabling an already enabled stream (send nothing).
  if (
    JSON.stringify(properties['StreamSpecification']) !==
    JSON.stringify(previousProperties['StreamSpecification'])
  ) {
    markUnsettled('StreamSpecification');
    const newViewType = this.extractStreamViewType(properties['StreamSpecification']);
    const prevViewType = this.extractStreamViewType(previousProperties['StreamSpecification']);
    const liveStream = table?.StreamSpecification;
    // DynamoDB keeps reporting a disabled stream's ARN as LatestStreamArn.
    const preUpdateStreamArn = table?.LatestStreamArn;
    let mintedStream = false;
    // True when the stream is live but the previous side does not describe it: its policy and tags
    // are then unknown, not empty.
    let contentsUnknown = false;

    if (newViewType && prevViewType && newViewType !== prevViewType) {
      await this.dynamoDBClient.send(
        new UpdateTableCommand({
          TableName: physicalId,
          StreamSpecification: { StreamEnabled: false } as StreamSpecification,
        })
      );
      await this.waitForTableActiveAfterUpdate(physicalId, maskSecrets);
      const reenable = await this.dynamoDBClient.send(
        new UpdateTableCommand({
          TableName: physicalId,
          StreamSpecification: {
            StreamEnabled: true,
            StreamViewType: newViewType,
          } as StreamSpecification,
        })
      );
      await this.waitForTableActiveAfterUpdate(physicalId, maskSecrets);
      latestStreamArn = await this.resolveMintedStreamArn(
        physicalId,
        reenable.TableDescription?.LatestStreamArn,
        preUpdateStreamArn
      );
      mintedStream = true;
      this.logger.debug(`Changed StreamViewType on DynamoDB table ${physicalId} to ${newViewType}`);
    } else if (
      newViewType &&
      liveStream?.StreamEnabled === true &&
      liveStream.StreamViewType === newViewType
    ) {
      contentsUnknown = prevViewType !== newViewType;
    } else if (newViewType) {
      const enable = await this.dynamoDBClient.send(
        new UpdateTableCommand({
          TableName: physicalId,
          StreamSpecification: {
            StreamEnabled: true,
            StreamViewType: newViewType,
          } as StreamSpecification,
        })
      );
      await this.waitForTableActiveAfterUpdate(physicalId, maskSecrets);
      latestStreamArn = await this.resolveMintedStreamArn(
        physicalId,
        enable.TableDescription?.LatestStreamArn,
        preUpdateStreamArn
      );
      mintedStream = true;
      this.logger.debug(`Enabled DynamoDB Stream on table ${physicalId} (${newViewType})`);
    } else {
      await this.dynamoDBClient.send(
        new UpdateTableCommand({
          TableName: physicalId,
          StreamSpecification: { StreamEnabled: false } as StreamSpecification,
        })
      );
      await this.waitForTableActiveAfterUpdate(physicalId, maskSecrets);
      latestStreamArn = undefined;
      this.logger.debug(`Disabled DynamoDB Stream on table ${physicalId}`);
    }

    if (newViewType) {
      await this.applyStreamMembers(
        logicalId,
        resourceType,
        physicalId,
        latestStreamArn,
        properties['StreamSpecification'],
        previousProperties['StreamSpecification'],
        mintedStream,
        maskSecrets,
        mintedStream ? preUpdateStreamArn : undefined,
        contentsUnknown
      );
    }
  }

  return latestStreamArn;
}

export async function applyIndexUpdates(
  this: DynamoDBTableProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined,
  markUnsettled: (key: string) => void,
  maskSecrets: SecretMasker,
  table: TableDescription | undefined,
  vectorIndexPlan: VectorIndexPlan | undefined,
  effectiveBillingMode: 'PROVISIONED' | 'PAY_PER_REQUEST',
  currentLiveIndexNames: Set<string> | undefined,
  currentLiveIndexByName:
    | Map<string, GlobalSecondaryIndexDescription & { IndexName: string }>
    | undefined,
  liveCapacityComparable: boolean,
  gsiHandledByBillingFlip: Set<string>
): Promise<void> {
  if (
    context?.unsettledProperties?.has('GlobalSecondaryIndexes') === true &&
    currentLiveIndexNames !== undefined
  ) {
    this.warnUndeclaredLiveIndexes(
      physicalId,
      currentLiveIndexNames,
      [previousProperties['GlobalSecondaryIndexes'], properties['GlobalSecondaryIndexes']],
      maskSecrets
    );
  }
  if (
    JSON.stringify(properties['GlobalSecondaryIndexes']) !==
    JSON.stringify(previousProperties['GlobalSecondaryIndexes'])
  ) {
    markUnsettled('GlobalSecondaryIndexes');
    await this.applyGsiUpdates(
      physicalId,
      resourceType,
      logicalId,
      withoutRefusedEmptyLists(resourceType, previousProperties, 'update')[
        'GlobalSecondaryIndexes'
      ] as GlobalSecondaryIndex[] | undefined,
      withoutRefusedEmptyLists(resourceType, properties, 'update')['GlobalSecondaryIndexes'] as
        | GlobalSecondaryIndex[]
        | undefined,
      properties['AttributeDefinitions'] as AttributeDefinition[] | undefined,
      gsiHandledByBillingFlip,
      currentLiveIndexNames,
      currentLiveIndexByName,
      liveCapacityComparable,
      effectiveBillingMode === 'PAY_PER_REQUEST',
      maskSecrets,
      (indexName) => context?.markAttempted?.('GlobalSecondaryIndexes', [indexName])
    );
  }

  if (vectorIndexPlan !== undefined) {
    await this.applyVectorIndexUpdates(
      physicalId,
      vectorIndexPlan,
      properties['AttributeDefinitions'] as AttributeDefinition[] | undefined,
      maskSecrets,
      () => markUnsettled('VectorIndexes'),
      (indexName) => context?.markAttempted?.('VectorIndexes', [indexName])
    );
  }

  if (
    JSON.stringify(properties['PointInTimeRecoverySpecification']) !==
    JSON.stringify(previousProperties['PointInTimeRecoverySpecification'])
  ) {
    markUnsettled('PointInTimeRecoverySpecification');
    await this.applyPointInTimeRecovery(
      physicalId,
      properties['PointInTimeRecoverySpecification'],
      previousProperties['PointInTimeRecoverySpecification'],
      maskSecrets
    );
  }

  if (
    JSON.stringify(properties['TimeToLiveSpecification']) !==
    JSON.stringify(previousProperties['TimeToLiveSpecification'])
  ) {
    markUnsettled('TimeToLiveSpecification');
    await this.applyTimeToLive(
      physicalId,
      properties['TimeToLiveSpecification'],
      previousProperties['TimeToLiveSpecification'],
      'update',
      { logicalId, resourceType, maskSecrets }
    );
  }

  if (
    JSON.stringify(properties['ResourcePolicy']) !==
    JSON.stringify(previousProperties['ResourcePolicy'])
  ) {
    if (!table?.TableArn) {
      throw new ProvisioningError(
        `Cannot apply ResourcePolicy change for DynamoDB table ${logicalId}: DescribeTable returned no TableArn`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    markUnsettled('ResourcePolicy');
    await this.applyResourcePolicy(
      table.TableArn,
      properties['ResourcePolicy'],
      previousProperties['ResourcePolicy']
    );
  }

  if (
    JSON.stringify(properties['KinesisStreamSpecification']) !==
    JSON.stringify(previousProperties['KinesisStreamSpecification'])
  ) {
    markUnsettled('KinesisStreamSpecification');
    await this.applyKinesisStreamingDestination(
      physicalId,
      properties['KinesisStreamSpecification'],
      previousProperties['KinesisStreamSpecification'],
      maskSecrets,
      context?.replayingState === true
        ? { restoredObservedProperties: context.restoredObservedProperties }
        : undefined
    );
  }

  if (
    JSON.stringify(properties['ContributorInsightsSpecification']) !==
    JSON.stringify(previousProperties['ContributorInsightsSpecification'])
  ) {
    markUnsettled('ContributorInsightsSpecification');
    await this.applyContributorInsights(
      physicalId,
      properties['ContributorInsightsSpecification'],
      previousProperties['ContributorInsightsSpecification'],
      maskSecrets
    );
  }

  // Must run after applyGsiUpdates so newly added indexes exist.
  await this.applyIndexContributorInsights(
    physicalId,
    properties['GlobalSecondaryIndexes'],
    previousProperties['GlobalSecondaryIndexes'],
    maskSecrets,
    () => markUnsettled('GlobalSecondaryIndexes')
  );
}
