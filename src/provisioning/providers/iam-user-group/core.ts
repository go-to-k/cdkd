import type { IAMUserGroupProvider } from '../iam-user-group-provider.js';
import { heldKeyDeleteSkip } from '../../held-key-delete-guard.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import type { DeleteContext } from '../../region-check.js';
import {
  createMaskedLogSinks,
  withDerivedNameMasks,
  type MaskerFn,
} from '../../masked-retry-logger.js';
import { isAuxiliaryFailure } from '../../auxiliary-failure.js';
import type {
  CreateContext,
  RefuseCreateAfterReadsContext,
  UpdateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceDeleteResult,
} from '../../../types/resource.js';
import { derivedNamePairs } from './shared.js';
import { userCreatePreflight, userCreateReadChecks } from './user-create.js';
import {
  additionCreateReadChecks,
  userToGroupAdditionPreflight,
} from './user-to-group-addition.js';

/**
 * build runs twice: keep it side-effect free and pass error as cause. AWS text can name the
 * caller's ARN, so it goes only to debug.
 */
export function wrapMaskedError(
  this: IAMUserGroupProvider,
  mask: MaskerFn,
  error: unknown,
  build: (maskedText: string) => ProvisioningError
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (!(error instanceof Error)) return build(mask(failure.detail));
  if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
  this.logger.debug(mask(build(mask(failure.detail)).message));
  const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
  return markRedactedCause(build(`${mask(failure.summary)}${relay}`));
}

export function cleanupFailureText(
  this: IAMUserGroupProvider,
  head: string,
  cleanupError: unknown,
  log: { mask: MaskerFn; debug: (message: string) => void }
): string {
  const failure = describeAwsFailure(cleanupError);
  if (!failure.redacted) return `${log.mask(failure.detail)}.`;
  log.debug(`${head}${log.mask(failure.detail)}`);
  return log.mask(failure.summary);
}

export function refuseCreate(
  this: IAMUserGroupProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): void {
  if (resourceType === 'AWS::IAM::User') userCreatePreflight(logicalId, resourceType, properties);
  if (resourceType === 'AWS::IAM::UserToGroupAddition') {
    userToGroupAdditionPreflight(logicalId, resourceType, properties);
  }
}

/** Reads only: this runs before a replacement's delete. */
export async function refuseCreateAfterReads(
  this: IAMUserGroupProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: RefuseCreateAfterReadsContext
): Promise<void> {
  if (resourceType !== 'AWS::IAM::User' && resourceType !== 'AWS::IAM::UserToGroupAddition') {
    return;
  }
  const log = withDerivedNameMasks(
    this.logger,
    createMaskedLogSinks(this.logger, context?.maskSecrets),
    derivedNamePairs(resourceType, logicalId, properties)
  );
  if (resourceType === 'AWS::IAM::User') {
    await userCreateReadChecks.call(this, logicalId, resourceType, properties, log);
  } else {
    await additionCreateReadChecks.call(this, logicalId, resourceType, properties, log);
  }
}

export async function create(
  this: IAMUserGroupProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  // A user / group name is rewritten from the template value, so mask it as a needle when that
  // value is a secret.
  const log = withDerivedNameMasks(
    this.logger,
    createMaskedLogSinks(this.logger, context?.maskSecrets),
    derivedNamePairs(resourceType, logicalId, properties)
  );
  switch (resourceType) {
    case 'AWS::IAM::User':
      return this.createUser(logicalId, resourceType, properties, log);
    case 'AWS::IAM::Group':
      return this.createGroup(logicalId, resourceType, properties, log);
    case 'AWS::IAM::UserToGroupAddition':
      return this.createUserToGroupAddition(logicalId, resourceType, properties, log);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId
      );
  }
}

export async function update(
  this: IAMUserGroupProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const log = withDerivedNameMasks(
    this.logger,
    createMaskedLogSinks(this.logger, context?.maskSecrets),
    [
      ...derivedNamePairs(resourceType, logicalId, properties),
      ...derivedNamePairs(resourceType, logicalId, previousProperties).map(
        ([raw]) => [raw, physicalId] as const
      ),
    ]
  );
  const replay =
    context?.replayingState === true
      ? { restoredObservedProperties: context.restoredObservedProperties }
      : undefined;
  switch (resourceType) {
    case 'AWS::IAM::User':
      return this.updateUser(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        log,
        context?.inlinePolicyClaimed,
        context?.recordedAttributes,
        replay,
        context?.changedProperties
      );
    case 'AWS::IAM::Group':
      return this.updateGroup(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        log,
        context?.inlinePolicyClaimed,
        context?.recordedAttributes,
        replay
      );
    case 'AWS::IAM::UserToGroupAddition':
      return this.updateUserToGroupAddition(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        log
      );
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

export async function deleteImpl(
  this: IAMUserGroupProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  switch (resourceType) {
    case 'AWS::IAM::User':
      return (
        (await heldKeyDeleteSkip(
          () => this.iamClient,
          resourceType,
          physicalId,
          (m) => this.logger.warn(m)
        )) ?? this.deleteUser(logicalId, physicalId, resourceType, context)
      );
    case 'AWS::IAM::Group':
      return this.deleteGroup(logicalId, physicalId, resourceType, context);
    case 'AWS::IAM::UserToGroupAddition':
      return this.deleteUserToGroupAddition(
        logicalId,
        physicalId,
        resourceType,
        properties,
        context
      );
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}
