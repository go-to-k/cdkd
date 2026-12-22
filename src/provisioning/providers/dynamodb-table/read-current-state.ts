import {
  DescribeTableCommand,
  DescribeContinuousBackupsCommand,
  DescribeContributorInsightsCommand,
  DescribeKinesisStreamingDestinationCommand,
  DescribeTimeToLiveCommand,
  GetResourcePolicyCommand,
  ListTagsOfResourceCommand,
  PolicyNotFoundException,
  ResourceNotFoundException,
  TableNotFoundException,
  type Tag,
} from '@aws-sdk/client-dynamodb';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import { takeTagWrite } from '../../tags-own-write-baseline.js';
import {
  CONTRIBUTOR_INSIGHTS_KEY,
  indexDeclaresContributorInsights,
  reverseMapIndexContributorInsights,
  reverseMapTableContributorInsights,
} from '../../dynamodb-contributor-insights.js';
import {
  STREAM_POLICY_KEY,
  STREAM_TAGS_KEY,
  declaredStreamPolicyMember,
  declaredStreamTagsMember,
  reverseMapStreamPolicy,
  streamDeclaresPolicy,
  streamDeclaresTags,
  streamPolicyMatchesDeclared,
  streamTagsMatchDeclared,
} from '../../dynamodb-stream-members.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  isAmbiguousOutcomeError,
  isThrottlingError,
  isTransientServerError,
} from '../../../deployment/retryable-errors.js';
import type { ReadCurrentStateContext, ResourceNotFound } from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { readbackVectorIndexes } from '../../dynamodb-vector-indexes.js';
import type { DynamoDBTableProvider } from '../dynamodb-table-provider.js';
import { withoutOnDemandResetSentinels } from './capacity.js';
import { desiredIndexEntriesByName, reverseMapSecondaryIndex } from './indexes.js';
import {
  declaresWarmThroughput,
  desiredBagIsInformative,
  readbackWarmThroughput,
  sentWarmThroughputMembers,
} from './warm-throughput.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';

/**
 * Not isRetryableTransientError: it treats "not authorized" as transient, and a role may be able
 * to write but never read.
 */
export function isTransientStreamReadFailure(err: unknown): boolean {
  return (
    isThrottlingError(err) ||
    isTransientServerError(err) ||
    isAmbiguousOutcomeError(err) ||
    err instanceof ResourceNotFoundException
  );
}

export async function readCurrentState(
  this: DynamoDBTableProvider,
  physicalId: string,
  logicalId: string,
  _resourceType: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  try {
    const resp = await this.dynamoDBClient.send(
      new DescribeTableCommand({ TableName: physicalId })
    );
    const table = resp.Table;
    if (!table) return undefined;

    const result: Record<string, unknown> = {};

    if (table.TableName !== undefined) result['TableName'] = table.TableName;
    if (table.KeySchema) result['KeySchema'] = table.KeySchema;
    if (table.AttributeDefinitions) {
      result['AttributeDefinitions'] = table.AttributeDefinitions;
    }
    if (table.BillingModeSummary?.BillingMode) {
      result['BillingMode'] = table.BillingModeSummary.BillingMode;
    }
    if (table.ProvisionedThroughput) {
      result['ProvisionedThroughput'] = {
        ReadCapacityUnits: table.ProvisionedThroughput.ReadCapacityUnits,
        WriteCapacityUnits: table.ProvisionedThroughput.WriteCapacityUnits,
      };
    }
    if (table.OnDemandThroughput) {
      const odt: Record<string, unknown> = {};
      if (table.OnDemandThroughput.MaxReadRequestUnits !== undefined) {
        odt['MaxReadRequestUnits'] = table.OnDemandThroughput.MaxReadRequestUnits;
      }
      if (table.OnDemandThroughput.MaxWriteRequestUnits !== undefined) {
        odt['MaxWriteRequestUnits'] = table.OnDemandThroughput.MaxWriteRequestUnits;
      }
      const ceilings = withoutOnDemandResetSentinels(odt);
      if (ceilings !== undefined && Object.keys(ceilings).length > 0) {
        result['OnDemandThroughput'] = ceilings;
      }
    }
    // AWS returns WarmThroughput for every table, so emit it only when declared.
    if (table.WarmThroughput && declaresWarmThroughput(properties)) {
      const informative = properties !== undefined && desiredBagIsInformative(properties);
      const wt = readbackWarmThroughput(
        table.WarmThroughput,
        informative ? sentWarmThroughputMembers(properties['WarmThroughput']) : undefined,
        informative ? properties['WarmThroughput'] : undefined
      );
      if (wt !== undefined) result['WarmThroughput'] = wt;
    }
    let streamMembersRead: Promise<void> = Promise.resolve();
    if (table.StreamSpecification?.StreamEnabled && table.StreamSpecification.StreamViewType) {
      const streamBlock: Record<string, unknown> = {
        StreamEnabled: true,
        StreamViewType: table.StreamSpecification.StreamViewType,
      };
      result['StreamSpecification'] = streamBlock;
      streamMembersRead = this.readStreamMembers(
        physicalId,
        table.LatestStreamArn,
        properties?.['StreamSpecification'],
        streamBlock,
        context?.afterOwnWrite === true
      );
    }
    // Emit only when present: `[]` would read as "remove all indexes" on update().
    const bagInformative = desiredBagIsInformative(properties);
    if (table.GlobalSecondaryIndexes && table.GlobalSecondaryIndexes.length > 0) {
      const desiredByName = desiredIndexEntriesByName(properties?.['GlobalSecondaryIndexes']);
      result['GlobalSecondaryIndexes'] = table.GlobalSecondaryIndexes.map((live) =>
        reverseMapSecondaryIndex(
          live,
          live.IndexName === undefined ? undefined : desiredByName.get(live.IndexName),
          bagInformative
        )
      );
    }
    if (table.LocalSecondaryIndexes && table.LocalSecondaryIndexes.length > 0) {
      const desiredByName = desiredIndexEntriesByName(properties?.['LocalSecondaryIndexes']);
      result['LocalSecondaryIndexes'] = table.LocalSecondaryIndexes.map((live) =>
        reverseMapSecondaryIndex(
          live,
          live.IndexName === undefined ? undefined : desiredByName.get(live.IndexName),
          bagInformative
        )
      );
    }
    const liveVectorIndexes = readbackVectorIndexes(table.VectorIndexes);
    if (liveVectorIndexes !== undefined) result['VectorIndexes'] = liveVectorIndexes;
    if (table.SSEDescription?.Status === 'ENABLED') {
      const sse: Record<string, unknown> = { SSEEnabled: true };
      if (table.SSEDescription.KMSMasterKeyArn !== undefined) {
        sse['KMSMasterKeyId'] = table.SSEDescription.KMSMasterKeyArn;
      }
      if (table.SSEDescription.SSEType !== undefined) {
        sse['SSEType'] = table.SSEDescription.SSEType;
      }
      result['SSESpecification'] = sse;
    }
    if (table.DeletionProtectionEnabled !== undefined) {
      result['DeletionProtectionEnabled'] = table.DeletionProtectionEnabled;
    }
    if (table.TableClassSummary?.TableClass) {
      result['TableClass'] = table.TableClassSummary.TableClass;
    }

    const tableArn = table.TableArn;
    const tagsWritten =
      context?.afterOwnWrite === true && tableArn !== undefined
        ? takeTagWrite('AWS::DynamoDB::Table', tableArn)
        : undefined;
    const tagsSettle = properties !== undefined && bagInformative ? tagsWritten : undefined;
    const [tags, pitr, ttl, resourcePolicy, kinesis, contributorInsights] = await Promise.all([
      tableArn
        ? tagsSettle === undefined
          ? this.readTableTags(tableArn)
          : this.readTableTagsBaseline(tableArn, tagsSettle, logicalId)
        : Promise.resolve(undefined),
      this.readPointInTimeRecovery(physicalId),
      this.readTimeToLive(physicalId),
      tableArn
        ? this.readTableResourcePolicy(
            physicalId,
            tableArn,
            false,
            properties !== undefined && bagInformative
              ? { desired: properties, afterOwnWrite: context?.afterOwnWrite === true }
              : undefined
          )
        : Promise.resolve(undefined),
      this.readKinesisStreamSpecification(physicalId),
      this.readTableContributorInsights(physicalId),
      this.readIndexContributorInsights(physicalId, result, properties, bagInformative),
      streamMembersRead,
    ]);
    if (tags === RESOURCE_NOT_FOUND) return RESOURCE_NOT_FOUND;
    if (tags !== undefined) result['Tags'] = tags;
    if (pitr !== undefined) result['PointInTimeRecoverySpecification'] = pitr;
    if (ttl !== undefined) result['TimeToLiveSpecification'] = ttl;
    if (resourcePolicy !== undefined) result['ResourcePolicy'] = resourcePolicy;
    if (kinesis !== undefined) result['KinesisStreamSpecification'] = kinesis;
    if (contributorInsights !== undefined) {
      result['ContributorInsightsSpecification'] = contributorInsights;
    }

    return result;
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
}

export async function readTableTags(
  this: DynamoDBTableProvider,
  tableArn: string
): Promise<ReturnType<typeof normalizeAwsTagsToCfn> | ResourceNotFound> {
  try {
    const tagsResp = await this.dynamoDBClient.send(
      new ListTagsOfResourceCommand({ ResourceArn: tableArn })
    );
    return normalizeAwsTagsToCfn(tagsResp.Tags);
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
}

export async function readPointInTimeRecovery(
  this: DynamoDBTableProvider,
  physicalId: string,
  strict = false
): Promise<Record<string, unknown> | undefined> {
  try {
    const pitrResp = await this.dynamoDBClient.send(
      new DescribeContinuousBackupsCommand({ TableName: physicalId })
    );
    const pitrDesc = pitrResp.ContinuousBackupsDescription?.PointInTimeRecoveryDescription;
    const pitrStatus = pitrDesc?.PointInTimeRecoveryStatus;
    if (!pitrStatus) return undefined;
    const pitr: Record<string, unknown> = {
      PointInTimeRecoveryEnabled: pitrStatus === 'ENABLED',
    };
    if (pitrStatus === 'ENABLED' && pitrDesc?.RecoveryPeriodInDays !== undefined) {
      pitr['RecoveryPeriodInDays'] = pitrDesc.RecoveryPeriodInDays;
    }
    return pitr;
  } catch (err) {
    if (strict || !(err instanceof TableNotFoundException)) throw err;
    this.logger.debug(
      `Could not read PointInTimeRecovery for ${physicalId}: ${describeAwsFailure(err).detail}`
    );
    return undefined;
  }
}

export async function readTimeToLive(
  this: DynamoDBTableProvider,
  physicalId: string,
  strict = false
): Promise<Record<string, unknown> | undefined> {
  try {
    const ttlResp = await this.dynamoDBClient.send(
      new DescribeTimeToLiveCommand({ TableName: physicalId })
    );
    const ttlDesc = ttlResp.TimeToLiveDescription;
    if (ttlDesc?.TimeToLiveStatus === 'ENABLED' && ttlDesc.AttributeName) {
      return { AttributeName: ttlDesc.AttributeName, Enabled: true };
    }
    return undefined;
  } catch (err) {
    if (strict || !(err instanceof ResourceNotFoundException)) throw err;
    this.logger.debug(
      `Could not read TimeToLive for ${physicalId}: ${describeAwsFailure(err).detail}`
    );
    return undefined;
  }
}

/**
 * GetResourcePolicy is eventually consistent: re-ask before believing an answer that differs from
 * the declared policy.
 */
export async function readTableResourcePolicy(
  this: DynamoDBTableProvider,
  physicalId: string,
  tableArn: string,
  _strict = false,
  settle?: { desired: Record<string, unknown>; afterOwnWrite: boolean }
): Promise<Record<string, unknown> | undefined> {
  const declared = settle !== undefined && streamDeclaresPolicy(settle.desired);
  const afterOwnWrite = settle?.afterOwnWrite === true;
  let lastPolicy: string | undefined;
  try {
    const readOnce = async (): Promise<string | undefined> => {
      try {
        const rpResp = await this.dynamoDBClient.send(
          new GetResourcePolicyCommand({ ResourceArn: tableArn })
        );
        lastPolicy = rpResp.Policy;
      } catch (err) {
        if (settle === undefined || !(err instanceof PolicyNotFoundException)) throw err;
        lastPolicy = undefined;
      }
      return lastPolicy;
    };
    const livePolicy =
      settle === undefined || (!declared && !afterOwnWrite)
        ? await readOnce()
        : await this.reAskUntilSettled(readOnce, (answer) =>
            declared
              ? streamPolicyMatchesDeclared(answer, settle.desired)
              : answer === undefined || answer === ''
          );
    const keepDeclared = afterOwnWrite && declared;
    if (!livePolicy) {
      return keepDeclared ? declaredStreamPolicyMember(settle?.desired) : undefined;
    }
    if (settle !== undefined) {
      return keepDeclared && !streamPolicyMatchesDeclared(livePolicy, settle.desired)
        ? declaredStreamPolicyMember(settle.desired)
        : reverseMapStreamPolicy(livePolicy, settle.desired);
    }
    let doc: unknown = livePolicy;
    try {
      doc = JSON.parse(livePolicy);
    } catch {
      // Leave as the raw string if AWS returned a non-JSON body.
    }
    return { PolicyDocument: doc };
  } catch (err) {
    const answered = lastPolicy !== undefined && lastPolicy !== '';
    if (declared && afterOwnWrite && (answered || isTransientStreamReadFailure(err))) {
      this.logger.debug(
        safeMsg`Kept the declared ResourcePolicy of ${physicalId} in the baseline captured after its write: the read failed before it settled`
      );
      return declaredStreamPolicyMember(settle?.desired);
    }
    if (declared && answered) return reverseMapStreamPolicy(lastPolicy, settle?.desired);
    if (!(err instanceof ResourceNotFoundException) && !(err instanceof PolicyNotFoundException)) {
      throw err;
    }
    if (!(err instanceof ResourceNotFoundException)) {
      this.logger.debug(
        `Could not read ResourcePolicy for ${physicalId}: ${describeAwsFailure(err).detail}`
      );
    }
    return undefined;
  }
}

/** UPDATING is a precision change in flight and still streams. */
export async function readKinesisStreamSpecification(
  this: DynamoDBTableProvider,
  physicalId: string,
  strict = false
): Promise<Record<string, unknown> | undefined> {
  try {
    const kResp = await this.dynamoDBClient.send(
      new DescribeKinesisStreamingDestinationCommand({ TableName: physicalId })
    );
    const active = (kResp.KinesisDataStreamDestinations ?? []).find(
      (d) =>
        d.DestinationStatus === 'ACTIVE' ||
        d.DestinationStatus === 'ENABLING' ||
        d.DestinationStatus === 'UPDATING'
    );
    if (!active?.StreamArn) return undefined;
    const kspec: Record<string, unknown> = { StreamArn: active.StreamArn };
    if (active.ApproximateCreationDateTimePrecision !== undefined) {
      kspec['ApproximateCreationDateTimePrecision'] = active.ApproximateCreationDateTimePrecision;
    }
    return kspec;
  } catch (err) {
    if (strict || !(err instanceof ResourceNotFoundException)) throw err;
    this.logger.debug(
      `Could not read KinesisStreamingDestination for ${physicalId}: ${describeAwsFailure(err).detail}`
    );
    return undefined;
  }
}

export async function readTableContributorInsights(
  this: DynamoDBTableProvider,
  physicalId: string,
  strict = false
): Promise<ReturnType<typeof reverseMapTableContributorInsights>> {
  try {
    const ciResp = await this.dynamoDBClient.send(
      new DescribeContributorInsightsCommand({ TableName: physicalId })
    );
    return reverseMapTableContributorInsights(
      ciResp.ContributorInsightsStatus,
      ciResp.ContributorInsightsMode
    );
  } catch (err) {
    if (strict || !(err instanceof ResourceNotFoundException)) throw err;
    this.logger.debug(
      `Could not read ContributorInsights for ${physicalId}: ${describeAwsFailure(err).detail}`
    );
    return undefined;
  }
}

/**
 * Read only declaring indexes: index key sets compare exactly, so an ungated block would be false
 * drift.
 */
export async function readIndexContributorInsights(
  this: DynamoDBTableProvider,
  physicalId: string,
  result: Record<string, unknown>,
  properties: Record<string, unknown> | undefined,
  bagInformative: boolean
): Promise<void> {
  const emittedGsis = result['GlobalSecondaryIndexes'];
  if (!bagInformative || !Array.isArray(emittedGsis)) return;
  const desiredByName = desiredIndexEntriesByName(properties?.['GlobalSecondaryIndexes']);
  // Sequential on purpose: a throttled read drops its block from the baseline.
  for (const emitted of emittedGsis as Array<Record<string, unknown>>) {
    const indexName = emitted['IndexName'];
    if (typeof indexName !== 'string') continue;
    const desiredEntry = desiredByName.get(indexName);
    if (!indexDeclaresContributorInsights(desiredEntry)) continue;
    try {
      const indexResp = await this.dynamoDBClient.send(
        new DescribeContributorInsightsCommand({
          TableName: physicalId,
          IndexName: indexName,
        })
      );
      const block = reverseMapIndexContributorInsights(
        indexResp.ContributorInsightsStatus,
        indexResp.ContributorInsightsMode,
        desiredEntry?.[CONTRIBUTOR_INSIGHTS_KEY]
      );
      if (block !== undefined) emitted[CONTRIBUTOR_INSIGHTS_KEY] = block;
    } catch (err) {
      if (!(err instanceof ResourceNotFoundException)) throw err;
      this.logger.debug(
        `Could not read ContributorInsights for index ${indexName} of ${physicalId}: ${describeAwsFailure(err).detail}`
      );
    }
  }
}

export async function reAskUntilSettled<T>(
  this: DynamoDBTableProvider,
  read: () => Promise<T>,
  settled: (answer: T) => boolean
): Promise<T> {
  let answer = await read();
  for (const delayMs of this.streamMemberRereadDelaysMs) {
    if (settled(answer)) break;
    await deadlineSleep(delayMs);
    answer = await read();
  }
  return answer;
}

/**
 * Stream reads are eventually consistent. Read only declared members: the baseline compares the
 * union of keys.
 */
export async function readStreamMembers(
  this: DynamoDBTableProvider,
  tableName: string,
  streamArn: string | undefined,
  desiredBlock: unknown,
  streamBlock: Record<string, unknown>,
  afterOwnWrite: boolean
): Promise<void> {
  if (streamArn === undefined || streamArn === '') return;
  const keepDeclared = (member: 'ResourcePolicy' | 'Tags', why: string): void => {
    const declared =
      member === STREAM_POLICY_KEY
        ? declaredStreamPolicyMember(desiredBlock)
        : declaredStreamTagsMember(desiredBlock);
    if (declared === undefined) return;
    streamBlock[member] = declared;
    this.logger.debug(
      safeMsg`Kept the declared stream ${member} of ${tableName} in the baseline captured after its write: ${why}`
    );
  };
  if (streamDeclaresPolicy(desiredBlock)) {
    let lastPolicy: string | undefined;
    try {
      const livePolicy = await this.reAskUntilSettled(
        async () => {
          try {
            const response = await this.dynamoDBClient.send(
              new GetResourcePolicyCommand({ ResourceArn: streamArn })
            );
            lastPolicy = response.Policy;
          } catch (err) {
            if (!(err instanceof PolicyNotFoundException)) throw err;
            lastPolicy = undefined;
          }
          return lastPolicy;
        },
        (answer) => streamPolicyMatchesDeclared(answer, desiredBlock)
      );
      if (afterOwnWrite && (livePolicy === undefined || livePolicy === '')) {
        keepDeclared(STREAM_POLICY_KEY, 'the read still found no policy');
      } else if (afterOwnWrite && !streamPolicyMatchesDeclared(livePolicy, desiredBlock)) {
        keepDeclared(STREAM_POLICY_KEY, 'the read still found another policy');
      } else {
        const member = reverseMapStreamPolicy(livePolicy, desiredBlock);
        if (member !== undefined) streamBlock[STREAM_POLICY_KEY] = member;
      }
    } catch (err) {
      this.logger.debug(
        `Could not read the stream ResourcePolicy for ${tableName}: ${describeAwsFailure(err).detail}`
      );
      if (afterOwnWrite && isTransientStreamReadFailure(err)) {
        keepDeclared(STREAM_POLICY_KEY, 'the read failed transiently');
      } else if (afterOwnWrite && lastPolicy !== undefined && lastPolicy !== '') {
        keepDeclared(STREAM_POLICY_KEY, 'the read failed after an unsettled answer');
      } else if (!(err instanceof ResourceNotFoundException)) {
        throw err;
      }
    }
  }
  if (streamDeclaresTags(desiredBlock)) {
    let lastTags: Array<{ Key: string; Value: string }> = [];
    try {
      const listOnce = async (): Promise<Array<{ Key: string; Value: string }>> => {
        const liveTags: Tag[] = [];
        let nextToken: string | undefined;
        do {
          const response = await this.dynamoDBClient.send(
            new ListTagsOfResourceCommand({ ResourceArn: streamArn, NextToken: nextToken })
          );
          liveTags.push(...(response.Tags ?? []));
          nextToken = response.NextToken;
        } while (nextToken !== undefined && nextToken !== '');
        lastTags = normalizeAwsTagsToCfn(liveTags);
        return lastTags;
      };
      const tags = await this.reAskUntilSettled(listOnce, (answer) =>
        streamTagsMatchDeclared(answer, desiredBlock)
      );
      const declared = (desiredBlock as Record<string, unknown>)[STREAM_TAGS_KEY];
      if (afterOwnWrite && tags.length === 0 && !streamTagsMatchDeclared(tags, desiredBlock)) {
        keepDeclared(STREAM_TAGS_KEY, 'the read still found no tags');
      } else if (tags.length > 0 || (Array.isArray(declared) && declared.length === 0)) {
        streamBlock[STREAM_TAGS_KEY] = tags;
      }
    } catch (err) {
      this.logger.debug(
        `Could not read the stream Tags for ${tableName}: ${describeAwsFailure(err).detail}`
      );
      if (afterOwnWrite && lastTags.length > 0) {
        streamBlock[STREAM_TAGS_KEY] = lastTags;
      } else if (afterOwnWrite && isTransientStreamReadFailure(err)) {
        keepDeclared(STREAM_TAGS_KEY, 'the read failed transiently');
      } else if (!(err instanceof ResourceNotFoundException)) {
        throw err;
      }
    }
  }
}
