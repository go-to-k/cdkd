import type { EFSProvider } from '../efs-provider.js';
import { EFSClient, TagResourceCommand, UntagResourceCommand } from '@aws-sdk/client-efs';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { type DeleteContext } from '../../region-check.js';
import { planTagDiff, tagPlanWarning } from '../../tag-list.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  isResourcePolicyPrincipalError,
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import { type ResourceNotFound } from '../../../types/resource.js';
import type {
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  CreateContext,
  UpdateContext,
} from '../../../types/resource.js';
import { createMaskedLogSinks, type MaskedLogSinks } from '../../masked-retry-logger.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from '../ambiguous-create.js';
import { isAuxiliaryFailure } from '../../auxiliary-failure.js';
import { markNotGone } from '../../not-gone.js';
import { withRemovalDefaults } from '../../update-removal.js';
import { mountTargetCreatePreflight } from './mount-target.js';
import { accessPointCreatePreflight } from './access-point.js';
import { EFS_FILE_SYSTEM_IMMUTABLE_PROPERTIES } from './file-system.js';
import { warnImmutablesKeptOnRevert } from '../../immutable-property-guard.js';
import {
  deadlineRetrySleep,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';

export function getClient(this: EFSProvider): EFSClient {
  if (!this.client) {
    // Build both clients in this one call so they capture the same active identity.
    this.client = new EFSClient({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
    this.mountTargetCreateClient = withoutServerErrorRetries(
      new EFSClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      })
    );
  }
  return this.client;
}

/**
 * CreateMountTarget has no idempotency token, so an SDK replay of a succeeded 5xx hits
 * MountTargetConflict; this client does not retry 5xx.
 */
export function getMountTargetCreateClient(this: EFSProvider): EFSClient {
  this.getClient();
  return this.mountTargetCreateClient as EFSClient;
}

/**
 * Thrown messages are persisted and AWS text can name role ARNs: pass only the class. `build` runs
 * twice, so keep it side-effect-free.
 */
export function wrapMaskedError(
  this: EFSProvider,
  log: MaskedLogSinks,
  error: unknown,
  build: (maskedText: string) => ProvisioningError
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return wrapMaskedAwsError(log.mask, error, build);
  log.debug(build(log.mask(failure.detail)).message);
  const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
  const wrapped = build(`${log.mask(failure.summary)}${relay}`);
  return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
}

/**
 * Delete classifiers read `NotFound` as already deleted; mark another object's NotFound class so
 * the record is kept.
 */
export function wrapDeleteError(
  this: EFSProvider,
  log: MaskedLogSinks,
  error: unknown,
  build: (maskedText: string) => ProvisioningError
): ProvisioningError {
  const thrown = this.wrapMaskedError(log, error, build);
  return error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
}

export function createPreflight(
  this: EFSProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): void {
  switch (resourceType) {
    case 'AWS::EFS::MountTarget':
      mountTargetCreatePreflight.call(this, logicalId, resourceType, properties, context);
      return;
    case 'AWS::EFS::AccessPoint':
      accessPointCreatePreflight(logicalId, resourceType, properties);
      return;
    default:
      return;
  }
}

export async function create(
  this: EFSProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
  switch (resourceType) {
    case 'AWS::EFS::FileSystem':
      return this.createFileSystem(logicalId, resourceType, properties, log);
    case 'AWS::EFS::MountTarget':
      return this.createMountTarget(logicalId, resourceType, properties, log, context);
    case 'AWS::EFS::AccessPoint':
      return this.createAccessPoint(logicalId, resourceType, properties, log);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId
      );
  }
}

export function update(
  this: EFSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
  properties = withRemovalDefaults(
    this.removalDefaults,
    resourceType,
    properties,
    previousProperties,
    context
  );
  switch (resourceType) {
    case 'AWS::EFS::FileSystem':
      return warnImmutablesKeptOnRevert(
        EFS_FILE_SYSTEM_IMMUTABLE_PROPERTIES,
        properties,
        previousProperties,
        context,
        { resourceType, logicalId, logger: log },
        () =>
          this.updateFileSystem(
            logicalId,
            physicalId,
            resourceType,
            properties,
            previousProperties,
            log,
            context?.replayingState === true || context?.desiredFromAwsReadback === true
          )
      );
    case 'AWS::EFS::MountTarget':
      return this.updateMountTarget(logicalId, physicalId, resourceType, properties, log);
    case 'AWS::EFS::AccessPoint':
      return this.updateAccessPoint(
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

export async function applyTagDiff(
  this: EFSProvider,
  resourceId: string,
  resourceType: string,
  logicalId: string,
  recorded: unknown,
  desired: unknown,
  log: MaskedLogSinks
): Promise<void> {
  const plan = planTagDiff(recorded, desired);
  const warning = tagPlanWarning(plan, resourceType, logicalId);
  if (warning !== undefined) log.warn(warning);
  if (plan.remove.length > 0) {
    await this.retryOnTransientControlPlane(
      () =>
        this.getClient().send(
          new UntagResourceCommand({ ResourceId: resourceId, TagKeys: plan.remove })
        ),
      `UntagResource ${resourceId}`,
      log
    );
  }
  if (plan.set.size > 0) {
    await this.retryOnTransientControlPlane(
      () =>
        this.getClient().send(
          new TagResourceCommand({
            ResourceId: resourceId,
            Tags: [...plan.set].map(([Key, Value]) => ({ Key, Value })),
          })
        ),
      `TagResource ${resourceId}`,
      log
    );
  }
}

export async function deleteImpl(
  this: EFSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  switch (resourceType) {
    case 'AWS::EFS::FileSystem':
      return this.deleteFileSystem(logicalId, physicalId, resourceType, context);
    case 'AWS::EFS::MountTarget':
      return this.deleteMountTarget(logicalId, physicalId, resourceType, context);
    case 'AWS::EFS::AccessPoint':
      return this.deleteAccessPoint(logicalId, physicalId, resourceType, context);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

export async function retryOnTransientControlPlane<T>(
  this: EFSProvider,
  op: () => Promise<T>,
  label: string,
  log: MaskedLogSinks,
  maxAttempts = 8
): Promise<T> {
  let delayMs = 2000;
  let lastRefusal: unknown;
  for (let attempt = 1; ; attempt++) {
    // go-to-k/cdkd#8837: a re-send past --resource-timeout reports the refusal it retried.
    throwIfDeadlineExpired(lastRefusal);
    try {
      return await op();
    } catch (error) {
      // Use `.detail`: the classifier matches AWS's wording, which `.summary` drops.
      const msg = describeAwsFailure(error).detail;
      const name = error instanceof Error ? error.name : '';
      const transient =
        /in progress|please retry|incorrect file system life ?cycle state|being (updated|modified)|try again/i.test(
          msg
        ) ||
        name === 'IncorrectFileSystemLifeCycleState' ||
        name === 'ConflictException' ||
        name === 'ThrottlingException' ||
        // PutFileSystemPolicy refuses a principal that IAM has not propagated yet.
        isResourcePolicyPrincipalError(msg);
      if (!transient || attempt >= maxAttempts) throw error;
      lastRefusal = error;
      log.debug(
        `Transient error on "${label}" (attempt ${attempt}/${maxAttempts}): ${msg} — retrying in ${delayMs}ms`
      );
      await deadlineRetrySleep(delayMs, error);
      delayMs = Math.min(delayMs * 2, 30000);
    }
  }
}

export async function readCurrentState(
  this: EFSProvider,
  physicalId: string,
  _logicalId: string,
  resourceType: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  switch (resourceType) {
    case 'AWS::EFS::FileSystem':
      return this.readFileSystem(physicalId);
    case 'AWS::EFS::AccessPoint':
      return this.readAccessPoint(physicalId);
    case 'AWS::EFS::MountTarget':
      return this.readMountTarget(physicalId);
    default:
      return undefined;
  }
}

export async function importImpl(
  this: EFSProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  switch (input.resourceType) {
    case 'AWS::EFS::FileSystem':
      return this.importFileSystem(input);
    case 'AWS::EFS::AccessPoint':
      return this.importAccessPoint(input);
    case 'AWS::EFS::MountTarget':
      return this.importMountTarget(input);
    default:
      return null;
  }
}
