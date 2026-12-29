import { sendAfterTableTags } from '../../dynamodb-tag-conflict.js';
import {
  DescribeTimeToLiveCommand,
  PutResourcePolicyCommand,
  DeleteResourcePolicyCommand,
  TagResourceCommand,
  UntagResourceCommand,
  UpdateContinuousBackupsCommand,
  type PointInTimeRecoverySpecification,
  UpdateTimeToLiveCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-dynamodb';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { compareTagLists, planTagDiff, tagPlanWarning } from '../../tag-list.js';
import { coerceCfnInteger } from '../../config-shape.js';
import {
  deadlineRetrySleep,
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import type { SecretMasker } from '../../../types/resource.js';
import {
  isTtlAlreadyDisabled,
  isTtlAlreadyEnabled,
  isTtlRateLimited,
  planTimeToLive,
  readTtlSpec,
  sendTtlWaitingOutRateLimit,
} from '../../dynamodb-ttl.js';
import type { DynamoDBTableProvider } from '../dynamodb-table-provider.js';
import { maskLeafValue } from './table-helpers.js';
import { recordTagWrite } from '../../tags-own-write-baseline.js';
import { pointInTimeRecoveryWireSpec } from '../../dynamodb-replica-settings.js';

export async function applyTagDiff(
  this: DynamoDBTableProvider,
  tableArn: string,
  resourceType: string,
  logicalId: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown,
  unsettled: {
    forceUpsert: boolean;
    beforeWrite: () => void;
    afterAdded?: (keys: string[]) => void;
  } = {
    forceUpsert: false,
    beforeWrite: () => undefined,
  }
): Promise<void> {
  const plan = planTagDiff(oldTagsRaw, newTagsRaw);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(tagWarning);
  }
  const toSet = unsettled.forceUpsert ? planTagDiff(undefined, newTagsRaw).set : plan.set;
  const tagsToAdd = [...toSet].map(([k, v]) => ({ Key: k, Value: v }));
  const tagsToRemove = plan.remove;
  if (tagsToRemove.length > 0 || tagsToAdd.length > 0) unsettled.beforeWrite();

  if (tagsToRemove.length > 0) {
    await sendAfterTableTags(
      () =>
        this.dynamoDBClient.send(
          new UntagResourceCommand({ ResourceArn: tableArn, TagKeys: tagsToRemove })
        ),
      (message) => this.logger.warn(message)
    );
    recordTagWrite('AWS::DynamoDB::Table', tableArn, [], tagsToRemove);
    this.logger.debug(`Removed ${tagsToRemove.length} tag(s) from DynamoDB table ${tableArn}`);
  }
  if (tagsToAdd.length > 0) {
    await sendAfterTableTags(
      () =>
        this.dynamoDBClient.send(
          new TagResourceCommand({ ResourceArn: tableArn, Tags: tagsToAdd })
        ),
      (message) => this.logger.warn(message)
    );
    recordTagWrite(
      'AWS::DynamoDB::Table',
      tableArn,
      tagsToAdd.map((t) => [t.Key, t.Value] as const),
      []
    );
    let recordedKeys: Set<string> | undefined;
    try {
      recordedKeys = new Set([...compareTagLists(undefined, oldTagsRaw).set.keys()]);
    } catch {
      recordedKeys = undefined;
    }
    unsettled.afterAdded?.(
      tagsToAdd
        .map((t) => t.Key)
        .filter((key) => recordedKeys !== undefined && !recordedKeys.has(key))
    );
    this.logger.debug(`Added/updated ${tagsToAdd.length} tag(s) on DynamoDB table ${tableArn}`);
  }
}

/**
 * An absent PITR spec means "no change" to AWS, so a removal must send PointInTimeRecoveryEnabled:
 * false.
 */
export async function applyPointInTimeRecovery(
  this: DynamoDBTableProvider,
  tableName: string,
  spec: unknown,
  previousSpec: unknown,
  maskSecrets: SecretMasker
): Promise<void> {
  let enabled: boolean | undefined;
  let recoveryPeriodInDays: number | undefined;
  if (spec !== undefined && spec !== null) {
    const s = spec as Record<string, unknown>;
    enabled = Boolean(s['PointInTimeRecoveryEnabled']);
    // AWS rejects RecoveryPeriodInDays alongside PointInTimeRecoveryEnabled: false.
    if (enabled && s['RecoveryPeriodInDays'] !== undefined) {
      // Not Number(): use CloudFormation's Integer grammar. A bad state-borne value is dropped
      // with a warning, not refused, so rollback still works.
      const rawRecoveryPeriod = s['RecoveryPeriodInDays'];
      recoveryPeriodInDays = coerceCfnInteger(rawRecoveryPeriod);
      if (recoveryPeriodInDays === undefined) {
        const warn = (message: string): void => this.logger.warn(maskSecrets(message));
        warn(
          `DynamoDB table ${tableName}: PointInTimeRecoverySpecification.RecoveryPeriodInDays ` +
            `${JSON.stringify(maskLeafValue(rawRecoveryPeriod, maskSecrets))} is not an Integer ` +
            `CloudFormation accepts (an optional sign and decimal digits only — no surrounding ` +
            `whitespace, hex, exponent or decimal point), so it was DROPPED from the ` +
            `UpdateContinuousBackups request: point-in-time recovery is enabled with DynamoDB's ` +
            `default recovery period instead of the declared one. Check for an unresolved ` +
            `intrinsic, or spell the value as a decimal integer.`
        );
      }
    }
  } else if (previousSpec !== undefined && previousSpec !== null) {
    enabled = false;
  }

  if (enabled === undefined) return;

  const pitrSpec: PointInTimeRecoverySpecification = pointInTimeRecoveryWireSpec(
    enabled,
    recoveryPeriodInDays
  );

  await this.retryOnTransientControlPlane(
    () =>
      this.dynamoDBClient.send(
        new UpdateContinuousBackupsCommand({
          TableName: tableName,
          PointInTimeRecoverySpecification: pitrSpec,
        })
      ),
    `enable PITR on ${tableName}`
  );
  this.logger.debug(
    `Set PointInTimeRecoveryEnabled=${enabled}${
      pitrSpec.RecoveryPeriodInDays !== undefined
        ? ` RecoveryPeriodInDays=${pitrSpec.RecoveryPeriodInDays}`
        : ''
    } on DynamoDB table ${tableName}`
  );
}

const TRANSIENT_CONTROL_PLANE_RETRY_MS = 2000;

function transientRetryBudgetMs(maxAttempts: number): number {
  let total = 0;
  for (let i = 0; i < maxAttempts - 1; i++) total += Math.min(2000 * 2 ** i, 30000);
  return total;
}

/**
 * Retries every 2 s within a total wait derived from maxAttempts, which is not an attempt count.
 * LimitExceededException (shared account quota) doubles its delay.
 */
export async function retryOnTransientControlPlane<T>(
  this: DynamoDBTableProvider,
  op: () => Promise<T>,
  label: string,
  maxAttempts = 8,
  options: {
    alsoTransient?: (error: unknown) => boolean;
    maskSecrets?: SecretMasker;
    // No retry past the resource deadline: a late mutation would disagree with state after
    // rollback.
    stopAtDeadline?: boolean;
  } = {}
): Promise<T> {
  const budgetMs = transientRetryBudgetMs(maxAttempts);
  let waitedMs = 0;
  let limitBackoffMs = TRANSIENT_CONTROL_PLANE_RETRY_MS;
  let lastRefusal: unknown;
  for (let attempt = 1; ; attempt++) {
    throwIfDeadlineExpired(lastRefusal);
    try {
      return await op();
    } catch (error) {
      // Use .detail: the classifier matches AWS's own wording, which .summary drops.
      const msg = describeAwsFailure(error).detail;
      const name = error instanceof Error ? error.name : '';
      const transient =
        /being enabled|being updated|please retry later|backups are being/i.test(msg) ||
        name === 'ResourceInUseException' ||
        name === 'LimitExceededException' ||
        options.alsoTransient?.(error) === true;
      const quotaLimited = name === 'LimitExceededException';
      const delayMs = Math.min(
        quotaLimited ? limitBackoffMs : TRANSIENT_CONTROL_PLANE_RETRY_MS,
        budgetMs - waitedMs
      );
      if (!transient || delayMs <= 0) throw error;
      lastRefusal = error;
      if (quotaLimited) limitBackoffMs = Math.min(limitBackoffMs * 2, 30000);
      const retryLine = `Transient error on "${label}" (attempt ${attempt}, ${waitedMs / 1000}s of ${budgetMs / 1000}s waited): ${msg} — retrying in ${delayMs}ms`;
      this.logger.debug(options.maskSecrets ? options.maskSecrets(retryLine) : retryLine);
      await deadlineRetrySleep(delayMs, error);
      waitedMs += delayMs;
      if (options.stopAtDeadline && enclosingDeadlineRemainingMs() <= 0) throw error;
    }
  }
}

export function assertNoActiveTtlAttributeNameChange(
  this: DynamoDBTableProvider,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  spec: unknown,
  previousSpec: unknown
): void {
  const cur = readTtlSpec(spec);
  const prev = readTtlSpec(previousSpec);
  if (
    cur.enabled &&
    prev.enabled &&
    cur.attributeName !== undefined &&
    prev.attributeName !== undefined &&
    cur.attributeName !== prev.attributeName
  ) {
    throw new ProvisioningError(
      `DynamoDB table ${logicalId}: cannot change the TimeToLive AttributeName ` +
        `from '${prev.attributeName}' to '${cur.attributeName}' in a single deploy. ` +
        `AWS allows TTL on only one attribute and rejects enabling it on a new ` +
        `attribute while TTL is still active on '${prev.attributeName}' ` +
        `("TimeToLive is active on a different AttributeName"); DynamoDB also limits ` +
        `UpdateTimeToLive to one change per table per ~1 hour. To change the TTL ` +
        `attribute, do it in two deploys: (1) remove TimeToLiveSpecification (or set ` +
        `Enabled: false) to disable TTL on '${prev.attributeName}', then (2) after the ` +
        `disable settles (~1h), deploy again enabling TTL on '${cur.attributeName}'.`,
      resourceType,
      logicalId,
      physicalId
    );
  }
}

/**
 * AWS refuses to disable a TTL that is not enabled, and refuses a second UpdateTimeToLive for a
 * while, so re-send until accepted or the resource times out.
 */
export async function applyTimeToLive(
  this: DynamoDBTableProvider,
  tableName: string,
  spec: unknown,
  previousSpec: unknown,
  mode: 'create' | 'update',
  ids: { logicalId: string; resourceType: string; maskSecrets: SecretMasker }
): Promise<void> {
  const plan = planTimeToLive(spec, previousSpec, mode);
  let enabled: boolean;
  let attributeName: string;
  if (plan.kind === 'none') return;
  if (plan.kind === 'disable-live') {
    const resp = await this.retryOnTransientControlPlane(
      () => this.dynamoDBClient.send(new DescribeTimeToLiveCommand({ TableName: tableName })),
      `read TTL on ${tableName}`,
      undefined,
      { maskSecrets: ids.maskSecrets }
    );
    const live = resp.TimeToLiveDescription;
    const status = live?.TimeToLiveStatus;
    if ((status !== 'ENABLED' && status !== 'ENABLING') || !live?.AttributeName) {
      this.logger.debug(
        ids.maskSecrets(
          `TimeToLive already ${status ?? 'DISABLED'} on DynamoDB table ${tableName}; nothing to disable`
        )
      );
      return;
    }
    enabled = false;
    attributeName = live.AttributeName;
  } else {
    enabled = plan.kind === 'enable';
    attributeName = plan.attributeName;
  }
  try {
    await sendTtlWaitingOutRateLimit(
      () =>
        this.retryOnTransientControlPlane(
          () =>
            this.dynamoDBClient.send(
              new UpdateTimeToLiveCommand({
                TableName: tableName,
                TimeToLiveSpecification: { Enabled: enabled, AttributeName: attributeName },
              })
            ),
          `${enabled ? 'set' : 'disable'} TTL on ${tableName}`,
          undefined,
          { maskSecrets: ids.maskSecrets, stopAtDeadline: true }
        ),
      {
        what: ids.maskSecrets(`DynamoDB TimeToLive rate-limit wait on ${tableName}`),
        announce: () =>
          this.logger.info(
            ids.maskSecrets(
              `DynamoDB table ${ids.logicalId}: TimeToLive was changed recently, and AWS ` +
                `refuses another change until its rate-limit interval passes (up to about an ` +
                `hour). Retrying every minute, like CloudFormation, within the resource timeout.`
            )
          ),
      }
    );
  } catch (error) {
    if (!enabled && isTtlAlreadyDisabled(describeAwsFailure(error).detail)) {
      this.logger.debug(
        ids.maskSecrets(`TimeToLive already disabled on DynamoDB table ${tableName}`)
      );
      return;
    }
    if (enabled && isTtlAlreadyEnabled(describeAwsFailure(error).detail)) {
      this.logger.debug(
        ids.maskSecrets(`TimeToLive already enabled on DynamoDB table ${tableName}`)
      );
      return;
    }
    if (isTtlRateLimited(describeAwsFailure(error).detail)) {
      throw new ProvisioningError(
        `DynamoDB table ${ids.logicalId}: AWS refused to ${enabled ? 'enable' : 'disable'} ` +
          `TimeToLive because it was already modified within DynamoDB's rate-limit interval, ` +
          `and kept refusing until the resource timeout ran out. Redeploy once the interval ` +
          `has passed (up to about an hour), or raise --resource-timeout.`,
        ids.resourceType,
        ids.logicalId,
        tableName,
        error instanceof Error ? error : undefined
      );
    }
    throw error;
  }
  this.logger.debug(
    ids.maskSecrets(
      `Set TimeToLive Enabled=${enabled} AttributeName=${attributeName} on DynamoDB table ${tableName}`
    )
  );
}

export async function applyResourcePolicy(
  this: DynamoDBTableProvider,
  tableArn: string,
  spec: unknown,
  previousSpec?: unknown
): Promise<void> {
  const policyDoc = this.extractResourcePolicyDocument(spec);
  if (policyDoc !== undefined) {
    // A preceding UpdateContinuousBackups leaves the table settling, so this call needs the
    // transient retry.
    await this.retryOnTransientControlPlane(
      () =>
        this.dynamoDBClient.send(
          new PutResourcePolicyCommand({ ResourceArn: tableArn, Policy: policyDoc })
        ),
      `put ResourcePolicy on ${tableArn}`
    );
    this.logger.debug(`Put ResourcePolicy on DynamoDB table ${tableArn}`);
    return;
  }

  if (previousSpec !== undefined && previousSpec !== null) {
    try {
      await this.retryOnTransientControlPlane(
        () => this.dynamoDBClient.send(new DeleteResourcePolicyCommand({ ResourceArn: tableArn })),
        `delete ResourcePolicy on ${tableArn}`
      );
      this.logger.debug(`Deleted ResourcePolicy on DynamoDB table ${tableArn}`);
    } catch (error) {
      if (!(error instanceof ResourceNotFoundException)) throw error;
    }
  }
}
