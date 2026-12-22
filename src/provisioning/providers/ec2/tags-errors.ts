import {
  CreateTagsCommand,
  DeleteTagsCommand,
  type ResourceType as Ec2TagResourceType,
  type TagSpecification,
} from '@aws-sdk/client-ec2';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { planTagDiff, tagPlanWarning, type CfnTagEntry } from '../../tag-list.js';
import { type MaskerFn } from '../../masked-retry-logger.js';
import { markNotGone } from '../../not-gone.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  explicitDenyPolicyKind,
  isExplicitDenyError,
  markNonRetryable,
  markRedactedCause,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import {
  CDKD_NOTES,
  CREATE_TAGS_DENIAL_NAMES,
  IDEMPOTENT_MISMATCH_NAMES,
  INSTANCE_NOT_FOUND_NAMES,
  LAUNCHED_INSTANCE_VISIBILITY_ATTEMPTS,
  isCreateTagsDenial,
  isNamedError,
  redactedEc2FailureText,
} from './common.js';
import { clearOwnWriteRemovals, recordOwnWriteRemoval } from '../../own-write-removals.js';
import type { EC2Provider } from '../ec2-provider.js';
import {
  deadlineRetrySleep,
  deadlineSleep,
  sleepWithinDeadline,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';

/**
 * A create denied ec2:CreateTags is re-sent once untagged. If that is denied too, surface the
 * CreateTags denial; any other re-send error surfaces as itself.
 */
export async function sendTaggedCreate<T>(
  this: EC2Provider,
  logicalId: string,
  tagResourceType: Ec2TagResourceType,
  tags: CfnTagEntry[],
  send: (tagSpecifications: TagSpecification[] | undefined) => Promise<T>
): Promise<{ response: T; tagsApplied: boolean }> {
  if (tags.length === 0) return { response: await send(undefined), tagsApplied: false };
  const tagSpecifications: TagSpecification[] = [
    { ResourceType: tagResourceType, Tags: tags.map((t) => ({ Key: t.Key, Value: t.Value })) },
  ];
  try {
    return { response: await send(tagSpecifications), tagsApplied: true };
  } catch (taggedError) {
    const tagsDenied = isCreateTagsDenial(taggedError);
    if (!tagsDenied && !isNamedError(taggedError, IDEMPOTENT_MISMATCH_NAMES)) throw taggedError;
    this.logger.debug(
      safeMsg`Create of ${logicalId} with tags was ${tagsDenied ? 'denied ec2:CreateTags' : 'refused for a client token an untagged create already used'}; ` +
        `retrying without tags and applying them with CreateTags`
    );
    try {
      return { response: await send(undefined), tagsApplied: false };
    } catch (untaggedError) {
      if (
        !tagsDenied ||
        !(taggedError instanceof Error) ||
        !isNamedError(untaggedError, CREATE_TAGS_DENIAL_NAMES)
      ) {
        throw untaggedError;
      }
      this.logger.debug(
        safeMsg`Create of ${logicalId} without tags was denied too; reporting the ec2:CreateTags denial`
      );
      // The re-send's AWS text names the session and policy ARN: debug only; the thrown message
      // gets a fixed note.
      const untaggedDetail = describeAwsFailure(untaggedError).detail;
      this.logger.debug(
        safeMsg`Create of ${logicalId} without tags was refused: ${untaggedDetail}`
      );
      const explicit = isExplicitDenyError(untaggedDetail);
      const kind = explicit ? explicitDenyPolicyKind(untaggedDetail) : undefined;
      const note =
        ` The create without tags was refused too (UnauthorizedOperation)` +
        `${explicit ? `; explicit deny${kind !== undefined ? ` (${kind})` : ''}` : ''}.`;
      taggedError.message = `${taggedError.message}${note}`;
      CDKD_NOTES.set(taggedError, note);
      if (explicit) markNonRetryable(taggedError);
      throw taggedError;
    }
  }
}

export async function applyTags(
  this: EC2Provider,
  resourceId: string,
  tags: CfnTagEntry[],
  logicalId: string,
  mask: MaskerFn,
  wrapSend: <T>(call: () => Promise<T>) => Promise<T> = (call) => call()
): Promise<void> {
  if (tags.length > 0) {
    try {
      await wrapSend(() =>
        this.ec2Client.send(
          new CreateTagsCommand({
            Resources: [resourceId],
            Tags: tags.map((t) => ({ Key: t.Key, Value: t.Value })),
          })
        )
      );
      this.logger.debug(`Applied ${tags.length} tag(s) to ${logicalId}`);
    } catch (error) {
      const tagHead = `Failed to apply tags to ${logicalId}: `;
      this.logger.warn(`${tagHead}${this.warnFailureText(tagHead, error, mask)}`);
    }
  }
}

export const OWN_WRITE_TAG_TYPES: ReadonlySet<string> = new Set([
  'AWS::EC2::VPC',
  'AWS::EC2::Subnet',
  'AWS::EC2::InternetGateway',
  'AWS::EC2::NatGateway',
  'AWS::EC2::RouteTable',
  'AWS::EC2::NetworkAcl',
  'AWS::EC2::EIP',
  'AWS::EC2::SecurityGroup',
]);

export async function applyTagDiff(
  this: EC2Provider,
  resourceId: string,
  resourceType: string,
  logicalId: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown,
  mask: MaskerFn
): Promise<void> {
  // Clear notes left by an earlier update that threw; a security group clears its own at update
  // start, rule removals included.
  if (OWN_WRITE_TAG_TYPES.has(resourceType) && resourceType !== 'AWS::EC2::SecurityGroup') {
    clearOwnWriteRemovals(resourceType, resourceId);
  }
  const plan = planTagDiff(oldTagsRaw, newTagsRaw);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(tagWarning);
  }
  const tagsToAdd = [...plan.set].map(([Key, Value]) => ({ Key, Value }));
  const tagsToRemove = plan.remove.map((Key) => ({ Key }));

  if (tagsToRemove.length > 0) {
    try {
      await this.ec2Client.send(
        new DeleteTagsCommand({
          Resources: [resourceId],
          Tags: tagsToRemove,
        })
      );
      this.logger.debug(`Removed ${tagsToRemove.length} tag(s) from ${resourceId}`);
      if (OWN_WRITE_TAG_TYPES.has(resourceType)) {
        for (const { Key } of tagsToRemove) {
          recordOwnWriteRemoval(resourceType, resourceId, 'Tags', Key);
        }
      }
    } catch (error) {
      const tagHead = `Failed to remove tags from ${resourceId}: `;
      this.logger.warn(`${tagHead}${this.warnFailureText(tagHead, error, mask)}`);
    }
  }
  if (tagsToAdd.length > 0) {
    try {
      await this.ec2Client.send(
        new CreateTagsCommand({
          Resources: [resourceId],
          Tags: tagsToAdd,
        })
      );
      this.logger.debug(`Added/updated ${tagsToAdd.length} tag(s) on ${resourceId}`);
    } catch (error) {
      const tagHead = `Failed to add tags on ${resourceId}: `;
      this.logger.warn(`${tagHead}${this.warnFailureText(tagHead, error, mask)}`);
    }
  }
}

/**
 * markNonRetryable on budget exhaustion: outer retry layers would otherwise restart the 10 min
 * budget each time. Only DependencyViolation is retried.
 */
export async function withDependencyViolationRetry<T>(
  this: EC2Provider,
  operation: () => Promise<T>,
  opts: { description: string; totalBudgetMs?: number }
): Promise<T> {
  const totalBudgetMs = opts.totalBudgetMs ?? 600_000;
  const initialDelayMs = 5_000;
  const maxDelayMs = 10_000;
  const startedAt = Date.now();

  let attempt = 0;
  let delay = initialDelayMs;
  // go-to-k/cdkd#8837: a re-send past --resource-timeout reports the refusal it retried.
  let lastRefusal: unknown;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    throwIfDeadlineExpired(lastRefusal);
    try {
      return await operation();
    } catch (error) {
      if (!this.isDependencyViolationError(error)) {
        throw error;
      }
      lastRefusal = error;
      const elapsed = Date.now() - startedAt;
      if (elapsed >= totalBudgetMs) {
        throw markNonRetryable(error as Error);
      }
      attempt += 1;
      const sleepMs = Math.min(delay, totalBudgetMs - elapsed);
      const message = describeAwsFailure(error).detail;
      this.logger.debug(
        `${opts.description}: dependency still mapped (attempt ${attempt}, retrying in ${sleepMs}ms): ${message}`
      );
      if (!(await sleepWithinDeadline(sleepMs, (ms) => this.sleep(ms)))) {
        throw markNotGone(markNonRetryable(error as Error));
      }
      delay = Math.min(delay * 2, maxDelayMs);
    }
  }
}

/**
 * Thrown messages are persisted and AWS text names the caller ARN. build must set error as cause
 * (retry classifiers read it) and be side-effect-free.
 */
export function wrapCaughtError(
  this: EC2Provider,
  mask: MaskerFn,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
  this.logger.debug(mask(build(mask(failure.detail)).message));
  const wrapped = build(redactedEc2FailureText(mask, error, failure));
  return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
}

/**
 * AWS-authored failure text names the caller's role ARN: warn with its class only; AWS text goes
 * to debug.
 */
export function warnFailureText(
  this: EC2Provider,
  head: string,
  error: unknown,
  mask: MaskerFn
): string {
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return mask(failure.detail);
  this.logger.debug(mask(`${head}${mask(failure.detail)}`));
  return mask(failure.summary);
}

export function warnFailureSentence(
  this: EC2Provider,
  head: string,
  error: unknown,
  mask: MaskerFn
): string {
  const text = this.warnFailureText(head, error, mask);
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/**
 * Marked not-gone: a class like KMSNotFoundException would read as already deleted and drop a live
 * resource's state. Test isNotFoundError first.
 */
export function wrapDeleteError(
  this: EC2Provider,
  mask: MaskerFn,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  const thrown = this.wrapCaughtError(mask, error, build);
  return error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
}

export function isDependencyViolationError(this: EC2Provider, error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { Code?: string; name?: string }).Code ?? '';
  const name = (error as { name?: string }).name ?? '';
  if (code === 'DependencyViolation' || name === 'DependencyViolation') return true;
  const message = error.message ?? '';
  return (
    message.includes('DependencyViolation') ||
    message.includes('has dependencies and cannot be deleted') ||
    message.includes('Network has some mapped public address')
  );
}

export function isIncorrectInstanceStateError(this: EC2Provider, error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { Code?: string }).Code ?? '';
  const name = (error as { name?: string }).name ?? '';
  if (code === 'IncorrectInstanceState' || name === 'IncorrectInstanceState') return true;
  return error.message.includes('IncorrectInstanceState');
}

/**
 * A just-launched instance can read NotFound; retry the READ, since failing here terminates it and
 * relaunches.
 */
export async function whileLaunchedInstanceNotVisible<T>(
  this: EC2Provider,
  logicalId: string,
  instanceId: string,
  call: () => Promise<T>
): Promise<T> {
  let lastRefusal: unknown;
  for (let attempt = 1; ; attempt++) {
    throwIfDeadlineExpired(lastRefusal); // go-to-k/cdkd#8837
    try {
      return await call();
    } catch (error) {
      lastRefusal = error;
      if (
        attempt >= LAUNCHED_INSTANCE_VISIBILITY_ATTEMPTS ||
        !isNamedError(error, INSTANCE_NOT_FOUND_NAMES)
      ) {
        throw error;
      }
      this.logger.debug(
        safeMsg`EC2 Instance ${logicalId} (${instanceId}) is not visible yet after launch (attempt ${String(attempt)}); retrying`
      );
      // go-to-k/cdkd#8837: past the deadline this reports the NotFound it
      // was retrying, not a bare stop.
      await deadlineRetrySleep(Math.min(1000 * 2 ** (attempt - 1), 8000), error, (ms) =>
        this.sleep(ms)
      );
    }
  }
}

export function sleep(this: EC2Provider, ms: number): Promise<void> {
  return deadlineSleep(ms);
}

export function isNotFoundError(this: EC2Provider, error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  const name = (error as { name?: string }).name ?? '';
  return (
    message.includes('not found') ||
    message.includes('does not exist') ||
    name === 'InvalidVpcID.NotFound' ||
    name === 'InvalidSubnetID.NotFound' ||
    name === 'InvalidInternetGatewayID.NotFound' ||
    name === 'InvalidVpnGatewayID.NotFound' ||
    name === 'InvalidVpnGatewayAttachment.NotFound' ||
    name === 'InvalidRouteTableID.NotFound' ||
    name === 'InvalidGroup.NotFound' ||
    name === 'InvalidAssociationID.NotFound' ||
    name === 'InvalidRoute.NotFound' ||
    name === 'InvalidInstanceID.NotFound' ||
    name === 'InvalidNetworkAclID.NotFound' ||
    name === 'InvalidNetworkAclEntry.NotFound' ||
    name === 'InvalidAllocationID.NotFound' ||
    name === 'InvalidAddressID.NotFound'
  );
}

export const tagsErrorsMethods = {
  sendTaggedCreate,
  applyTags,
  applyTagDiff,
  withDependencyViolationRetry,
  wrapCaughtError,
  warnFailureText,
  warnFailureSentence,
  wrapDeleteError,
  isDependencyViolationError,
  isIncorrectInstanceStateError,
  whileLaunchedInstanceNotVisible,
  sleep,
  isNotFoundError,
};
