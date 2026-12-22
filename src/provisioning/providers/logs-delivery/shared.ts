import {
  ListTagsForResourceCommand,
  TagResourceCommand,
  UntagResourceCommand,
  type CloudWatchLogsClient,
} from '@aws-sdk/client-cloudwatch-logs';
import type { ConsoleLogger } from '../../../utils/logger.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { markRedactedCause, relayedNameCollision } from '../../../deployment/retryable-errors.js';
import { isAuxiliaryFailure } from '../../auxiliary-failure.js';
import { logicalIdShown } from '../../composite-id.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import { configBooleanRefusal, coerceCfnBoolean } from '../../config-shape.js';
import {
  planTagDiff,
  refuseMalformedDesiredTags,
  tagPlanWarning,
  type CfnTagEntry,
} from '../../tag-list.js';
import type { CreateContext, UpdateContext } from '../../../types/resource.js';

export function isLogsNotFound(error: unknown): boolean {
  return error instanceof Error && error.name === 'ResourceNotFoundException';
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A refusal on a state-borne bag would make rollback impossible, so readers warn and omit instead. */
export function isStateBorne(context?: CreateContext | UpdateContext): boolean {
  if (context?.replayingState === true) return true;
  return (
    context !== undefined &&
    'desiredFromAwsReadback' in context &&
    context.desiredFromAwsReadback === true
  );
}

export class PropertyReader {
  private readonly properties: Record<string, unknown>;
  private readonly what: string;
  private readonly resourceType: string;
  private readonly logicalId: string;
  private readonly physicalId: string | undefined;
  private readonly logger: ConsoleLogger;
  private readonly stateBorne: boolean;

  constructor(
    properties: Record<string, unknown>,
    what: string,
    resourceType: string,
    logicalId: string,
    physicalId: string | undefined,
    logger: ConsoleLogger,
    stateBorne: boolean
  ) {
    this.properties = properties;
    this.what = what;
    this.resourceType = resourceType;
    this.logicalId = logicalId;
    this.physicalId = physicalId;
    this.logger = logger;
    this.stateBorne = stateBorne;
  }

  private refuse(message: string): undefined {
    const text = `${message} for ${this.what} ${logicalIdShown(this.logicalId)}`;
    if (this.stateBorne) {
      this.logger.warn(safeMsg`${text}; omitting it while applying a state-borne bag`);
      return undefined;
    }
    throw new ProvisioningError(text, this.resourceType, this.logicalId, this.physicalId);
  }

  requiredString(key: string): string {
    const value = this.properties[key];
    if (typeof value === 'string' && value !== '') return value;
    throw new ProvisioningError(
      `${key} must be a non-empty string for ${this.what} ${logicalIdShown(this.logicalId)}`,
      this.resourceType,
      this.logicalId,
      this.physicalId
    );
  }

  optionalString(key: string): string | undefined {
    const value = this.properties[key];
    if (value === undefined || typeof value === 'string') return value;
    return this.refuse(`${key} must be a string`);
  }

  optionalStringList(key: string): string[] | undefined {
    const value = this.properties[key];
    if (value === undefined) return undefined;
    if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
      return [...(value as string[])];
    }
    return this.refuse(`${key} must be a list of strings`);
  }

  optionalStringMap(key: string): Record<string, string> | undefined {
    const value = this.properties[key];
    if (value === undefined) return undefined;
    if (isPlainRecord(value) && Object.values(value).every((v) => typeof v === 'string')) {
      return { ...(value as Record<string, string>) };
    }
    return this.refuse(`${key} must be a map of string values`);
  }

  optionalBoolean(key: string): boolean | undefined {
    const refusal = configBooleanRefusal(this.properties, key, 'Properties');
    if (refusal !== undefined) return this.refuse(refusal);
    return coerceCfnBoolean(this.properties[key]);
  }

  tags(): CfnTagEntry[] {
    return refuseMalformedDesiredTags(
      this.properties['Tags'],
      this.resourceType,
      this.logicalId,
      this.physicalId
    );
  }
}

export function tagMap(tags: CfnTagEntry[]): Record<string, string> | undefined {
  return tags.length > 0 ? Object.fromEntries(tags.map((t) => [t.Key, t.Value])) : undefined;
}

export async function reconcileTags(
  client: CloudWatchLogsClient,
  logger: ConsoleLogger,
  arn: string,
  resourceType: string,
  logicalId: string,
  newTags: unknown,
  oldTags: unknown
): Promise<void> {
  const plan = planTagDiff(oldTags, newTags);
  const warning = tagPlanWarning(plan, resourceType, logicalId);
  if (warning !== undefined) logger.warn(warning);
  if (plan.remove.length > 0) {
    await client.send(new UntagResourceCommand({ resourceArn: arn, tagKeys: plan.remove }));
  }
  if (plan.set.size > 0) {
    await client.send(
      new TagResourceCommand({ resourceArn: arn, tags: Object.fromEntries(plan.set) })
    );
  }
}

export async function readTags(
  client: CloudWatchLogsClient,
  arn: string
): Promise<Array<{ Key: string; Value: string }>> {
  const resp = await client.send(new ListTagsForResourceCommand({ resourceArn: arn }));
  return normalizeAwsTagsToCfn(resp.tags);
}

/**
 * AWS-authored text can name the caller's role ARN and is persisted, so only the error class goes
 * in the message.
 */
export function wrapLogsError(
  logger: ConsoleLogger,
  what: string,
  operation: string,
  logicalId: string,
  resourceType: string,
  physicalId: string | undefined,
  error: unknown
): ProvisioningError {
  if (error instanceof ProvisioningError) return error;
  const cause = error instanceof Error ? error : undefined;
  const build = (text: string): ProvisioningError =>
    new ProvisioningError(
      `Failed to ${operation} ${what} ${logicalIdShown(logicalId)}: ${text}`,
      resourceType,
      logicalId,
      physicalId,
      cause
    );
  const failure = describeAwsFailure(error);
  if (!(error instanceof Error) || !failure.redacted) return build(failure.detail);
  logger.debug(build(failure.detail).message);
  const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
  return markRedactedCause(build(`${failure.summary}${relay}`));
}
