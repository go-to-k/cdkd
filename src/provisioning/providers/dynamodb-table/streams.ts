import {
  DescribeTableCommand,
  PutResourcePolicyCommand,
  DeleteResourcePolicyCommand,
  TagResourceCommand,
  UntagResourceCommand,
  UpdateContributorInsightsCommand,
  PolicyNotFoundException,
  ResourceNotFoundException,
  type ContributorInsightsAction,
  type ContributorInsightsMode,
} from '@aws-sdk/client-dynamodb';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { isResourcePolicyPrincipalError } from '../../../deployment/retryable-errors.js';
import {
  CONTRIBUTOR_INSIGHTS_KEY,
  type ContributorInsightsOp,
  planContributorInsightsOp,
  planIndexContributorInsightsOps,
  readContributorInsightsSpec,
} from '../../dynamodb-contributor-insights.js';
import { type StreamMemberOp, planStreamMemberOps } from '../../dynamodb-stream-members.js';
import type { SecretMasker } from '../../../types/resource.js';
import type { DynamoDBTableProvider } from '../dynamodb-table-provider.js';
import { waitForContributorInsightsSettled } from '../dynamodb-settle-waits.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

/**
 * streamArn must be the current LatestStreamArn. If calls are planned, a missing or dead arn must
 * throw, never skip. Never log the policy text.
 */
export async function applyStreamMembers(
  this: DynamoDBTableProvider,
  logicalId: string,
  resourceType: string,
  tableName: string,
  streamArn: string | undefined,
  desiredBlock: unknown,
  previousBlock: unknown,
  freshStream: boolean,
  maskSecrets: SecretMasker,
  deadStreamArn?: string,
  contentsUnknown = false
): Promise<void> {
  const warn = (message: string): void => this.logger.warn(maskSecrets(message));
  const debug = (message: string): void => this.logger.debug(maskSecrets(message));
  const ops = planStreamMemberOps(
    desiredBlock,
    previousBlock,
    { freshStream, contentsUnknown },
    (reason) =>
      warn(
        `DynamoDB table ${tableName}: ${reason}, so that member of the stream was left as ` +
          `it is. The value came from a recorded state, which a template edit cannot reach.`
      )
  );
  if (ops.length === 0) return;
  if (streamArn === undefined || streamArn === '' || streamArn === deadStreamArn) {
    throw new ProvisioningError(
      `Cannot apply StreamSpecification.ResourcePolicy / Tags for DynamoDB table ${logicalId}: ` +
        `DescribeTable returned no ${deadStreamArn === undefined ? '' : 'new '}LatestStreamArn`,
      resourceType,
      logicalId,
      tableName
    );
  }
  for (const op of ops) {
    throwIfDeadlineExpired();
    await this.sendStreamMemberOp(streamArn, op, freshStream, maskSecrets);
    debug(`Applied ${op.kind} to the stream of DynamoDB table ${tableName}`);
  }
}

export async function sendStreamMemberOp(
  this: DynamoDBTableProvider,
  streamArn: string,
  op: StreamMemberOp,
  freshStream: boolean,
  maskSecrets: SecretMasker
): Promise<void> {
  throwIfDeadlineExpired();
  const target = maskSecrets(streamArn);
  const retryOptions = {
    maskSecrets,
    ...(freshStream
      ? { alsoTransient: (error: unknown) => error instanceof ResourceNotFoundException }
      : {}),
  };
  const send = (call: () => Promise<unknown>, label: string): Promise<unknown> =>
    this.retryOnTransientControlPlane(call, label, undefined, retryOptions);
  switch (op.kind) {
    case 'deletePolicy':
      try {
        await send(
          () =>
            this.dynamoDBClient.send(new DeleteResourcePolicyCommand({ ResourceArn: streamArn })),
          `delete the stream ResourcePolicy of ${target}`
        );
      } catch (error) {
        if (!(error instanceof PolicyNotFoundException)) throw error;
      }
      return;
    case 'untag':
      await send(
        () =>
          this.dynamoDBClient.send(
            new UntagResourceCommand({ ResourceArn: streamArn, TagKeys: op.keys })
          ),
        `untag the stream ${target}`
      );
      return;
    case 'tag':
      await send(
        () =>
          this.dynamoDBClient.send(
            new TagResourceCommand({ ResourceArn: streamArn, Tags: op.tags })
          ),
        `tag the stream ${target}`
      );
      return;
    case 'putPolicy':
      // A principal IAM has not propagated is refused for a few seconds; retry only this call, the
      // table already exists.
      await this.retryOnTransientControlPlane(
        () =>
          this.dynamoDBClient.send(
            new PutResourcePolicyCommand({ ResourceArn: streamArn, Policy: op.document })
          ),
        `put the stream ResourcePolicy of ${target}`,
        undefined,
        {
          ...retryOptions,
          alsoTransient: (error: unknown) =>
            retryOptions.alsoTransient?.(error) === true ||
            isResourcePolicyPrincipalError(describeAwsFailure(error).detail),
        }
      );
      return;
  }
}

/**
 * DynamoDB still reports a disabled stream's arn as LatestStreamArn, so trust the echoed arn only
 * if it differs from the pre-update one.
 */
export async function resolveMintedStreamArn(
  this: DynamoDBTableProvider,
  tableName: string,
  echoedArn: string | undefined,
  preUpdateArn: string | undefined
): Promise<string | undefined> {
  return echoedArn !== undefined && echoedArn !== preUpdateArn
    ? echoedArn
    : this.describeLatestStreamArn(tableName);
}

export async function describeLatestStreamArn(
  this: DynamoDBTableProvider,
  tableName: string
): Promise<string | undefined> {
  const response = await this.dynamoDBClient.send(
    new DescribeTableCommand({ TableName: tableName })
  );
  return response.Table?.LatestStreamArn;
}

export async function applyContributorInsights(
  this: DynamoDBTableProvider,
  tableName: string,
  spec: unknown,
  previousSpec: unknown,
  maskSecrets: SecretMasker
): Promise<void> {
  const warn = (message: string): void => this.logger.warn(maskSecrets(message));
  const op = planContributorInsightsOp(
    readContributorInsightsSpec(spec, CONTRIBUTOR_INSIGHTS_KEY),
    readContributorInsightsSpec(previousSpec, CONTRIBUTOR_INSIGHTS_KEY),
    (reason) =>
      warn(
        `DynamoDB table ${tableName}: ${reason}, so Contributor Insights was left as it is. ` +
          `Fix the template value and re-deploy.`
      )
  );
  if (op === undefined) return;
  await this.sendContributorInsightsOp(tableName, op, maskSecrets);
}

/**
 * UpdateContributorInsights gives a non-retried ResourceNotFoundException for a non-ACTIVE index,
 * so wait for indexes first.
 */
export async function applyIndexContributorInsights(
  this: DynamoDBTableProvider,
  tableName: string,
  desiredIndexes: unknown,
  previousIndexes: unknown,
  maskSecrets: SecretMasker,
  beforeSend: () => void = () => undefined
): Promise<void> {
  const warn = (message: string): void => this.logger.warn(maskSecrets(message));
  const ops = planIndexContributorInsightsOps(
    desiredIndexes,
    previousIndexes,
    (indexName, reason) =>
      warn(
        `${this.indexScopeAt(indexName, tableName, maskSecrets)}: ${reason}, so its ` +
          `Contributor Insights was left as it is. Fix the template value and re-deploy.`
      )
  );
  if (ops.length === 0) return;
  await this.waitForTableAndIndexesActive(tableName, undefined, { maskSecrets });
  for (const op of ops) {
    beforeSend();
    throwIfDeadlineExpired();
    await this.sendContributorInsightsOp(tableName, op, maskSecrets);
  }
}

export async function sendContributorInsightsOp(
  this: DynamoDBTableProvider,
  tableName: string,
  op: ContributorInsightsOp,
  maskSecrets: SecretMasker
): Promise<void> {
  const debug = (message: string): void => this.logger.debug(maskSecrets(message));
  const target =
    op.indexName === undefined
      ? `DynamoDB table ${tableName}`
      : this.indexScopeAt(op.indexName, tableName, maskSecrets);
  const answered = await this.retryOnTransientControlPlane(
    () =>
      this.dynamoDBClient.send(
        new UpdateContributorInsightsCommand({
          TableName: tableName,
          ...(op.indexName !== undefined ? { IndexName: op.indexName } : {}),
          ContributorInsightsAction: op.action as ContributorInsightsAction,
          ...(op.mode !== undefined
            ? { ContributorInsightsMode: op.mode as ContributorInsightsMode }
            : {}),
        })
      ),
    `set ContributorInsights on ${target}`
  );
  debug(
    `Set ContributorInsightsAction=${op.action}${
      op.mode !== undefined ? ` Mode=${op.mode}` : ''
    } on ${target}`
  );
  // The call answers ENABLING / DISABLING; CloudFormation completes only at ENABLED / DISABLED.
  await waitForContributorInsightsSettled(
    this.dynamoDBClient,
    tableName,
    op.indexName,
    op.action,
    target,
    {
      maskSecrets,
      debug,
      ...(answered?.ContributorInsightsStatus !== undefined && {
        answeredStatus: answered.ContributorInsightsStatus,
      }),
    }
  );
}
