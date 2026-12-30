import { maskHandlerText } from '../../../deployment/resource-secrets-scope.js';
import type { CustomResourceProvider } from '../custom-resource-provider.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { S3Client } from '@aws-sdk/client-s3';
import { displayIdent } from '../../../utils/display-safe.js';
import { getAccountInfo } from '../../../deployment/intrinsic-function-resolver.js';
import { rebuildClientForBucketRegion } from '../../../utils/bucket-region-client.js';
import { AccountIdUnavailableError, ProvisioningError } from '../../../utils/error-handler.js';
import type { InterruptWatch } from '../../interrupt-watch.js';
import { markRedactedCause } from '../../../deployment/retryable-errors.js';
import type {
  ResourceCreateResult,
  ResourceUpdateResult,
  CreateContext,
  UpdateContext,
} from '../../../types/resource.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { reportCreatedResource, reportedCreatedResource } from '../../created-resource-sink.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { noteCustomResourceFailure } from '../../../local/custom-resource-runtime-gate.js';
import {
  crUnresolvedTokenUpdateRemedy,
  CR_UNRESOLVED_TOKEN_CREATE_REMEDY,
} from './delete-skip-reasons.js';
import { DELETE_ACCOUNT_LOOKUP_RETRY_DELAYS_MS } from './retry-policy.js';
import { syntheticStackId, respondedPhysicalId } from './response-body.js';
import { recordedCustomResourceStackIdOf } from '../../custom-resource-stack-id.js';
import {
  ResourceDeadlineStoppedError,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { beginUnknownSecretWriter } from '../../secret-written-versions.js';

/** Async CRs poll up to 1h, past the 30m global timeout; reporting this stops a mid-poll abort. */
export function getMinResourceTimeoutMs(this: CustomResourceProvider): number {
  return this.asyncResponseTimeoutMs;
}

/**
 * No region parameter: the bucket region is probed lazily from the shared S3 client, so --profile
 * credentials carry over.
 */
export function setResponseBucket(this: CustomResourceProvider, bucket: string): void {
  this.responseBucket = bucket;
  this.responseClientGeneration++;
  this.responseClientResolved = false;
  this.responseClientResolveInFlight = null;
}

export function replaceS3Client(this: CustomResourceProvider, replacement: S3Client): void {
  if (this.ownsS3Client) {
    (this.s3Client as { destroy?: () => void }).destroy?.();
  }
  this.s3Client = replacement;
  this.ownsS3Client = true;
}

export async function ensureResponseClient(this: CustomResourceProvider): Promise<void> {
  if (this.responseClientResolved || !this.responseBucket) return;
  if (this.responseClientResolveInFlight) return this.responseClientResolveInFlight;

  const bucket = this.responseBucket;
  const generation = this.responseClientGeneration;
  this.responseClientResolveInFlight = (async (): Promise<void> => {
    try {
      const replacement = await rebuildClientForBucketRegion(this.s3Client, bucket, {
        reuseClientCredentials: true,
        tolerateNonStandardClient: true,
        onRebuild: ({ bucketRegion, currentRegion }) => {
          this.logger.debug(
            `Custom resource response bucket ` +
              `${displayIdent(bucket)} is in ${displayIdent(bucketRegion)} (client was ` +
              `${displayIdent(currentRegion)}); building a ` +
              `region-corrected S3 client for response operations.`
          );
        },
      });
      if (generation !== this.responseClientGeneration) {
        (replacement as { destroy?: () => void } | null)?.destroy?.();
        return;
      }
      if (replacement) {
        this.replaceS3Client(replacement);
      }
      this.responseClientResolved = true;
    } finally {
      if (generation === this.responseClientGeneration) {
        this.responseClientResolveInFlight = null;
      }
    }
  })();

  return this.responseClientResolveInFlight;
}

export async function resolveSyntheticStackId(
  this: CustomResourceProvider,
  logicalId: string,
  operation: string,
  watch: InterruptWatch,
  recorded?: string
): Promise<string> {
  const handed = recordedCustomResourceStackIdOf(recorded);
  if (handed !== undefined) return handed;
  const retryDelays = operation === 'Delete' ? DELETE_ACCOUNT_LOOKUP_RETRY_DELAYS_MS : [];
  for (let attempt = 0; ; attempt++) {
    try {
      return syntheticStackId(logicalId, await getAccountInfo(this.configuredRegion));
    } catch (error) {
      const delayMs = retryDelays[attempt];
      if (!(error instanceof AccountIdUnavailableError) || delayMs === undefined) throw error;
      this.logger.warn(
        `Custom resource ${logicalId}: the Delete request cannot be sent until the account is ` +
          `known: ${error.message} Asking again in ${delayMs / 1000}s ` +
          `(attempt ${attempt + 1}/${retryDelays.length + 1}).`
      );
      try {
        await this.sleepInterruptibly(delayMs, watch);
      } catch (stop) {
        if (stop instanceof ResourceDeadlineStoppedError) throwIfDeadlineExpired(error);
        throw stop;
      }
    }
  }
}

/**
 * AWS error text is withheld (persisted; may name role ARNs); keep `cause`. Must stay a method for
 * gen-update-wrap-coverage.
 */
export function wrapCaughtError(
  this: CustomResourceProvider,
  mask: MaskerFn | undefined,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return build(failure.detail);
  this.logger.debug(maskerOrIdentity(mask)(build(failure.detail).message));
  const wrapped = build(failure.summary);
  return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
}

/**
 * Must make no AWS call: a destroy-then-create replacement runs this before deleting the old
 * resource.
 */
export function createPreflight(
  this: CustomResourceProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): string {
  const serviceToken = properties['ServiceToken'];

  if (!serviceToken) {
    throw new ProvisioningError(
      `ServiceToken is required for custom resource ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  if (typeof serviceToken !== 'string') {
    throw new ProvisioningError(
      `Custom Resource ${logicalId}: ServiceToken is not a resolved string ARN (got ${typeof serviceToken}). ` +
        CR_UNRESOLVED_TOKEN_CREATE_REMEDY,
      resourceType,
      logicalId
    );
  }

  this.refuseResolvedSecret(logicalId, resourceType, properties);
  return serviceToken;
}

export async function create(
  this: CustomResourceProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating custom resource ${logicalId} (${resourceType})`);

  const serviceToken = createPreflight.call(this, logicalId, resourceType, properties, context);
  // A needle under the masker's length floor matches only as the whole text, so a value handed over
  // by the handler is masked alone before it joins a sentence.
  const show = maskerOrIdentity(context?.maskSecrets);

  try {
    const cfnResponse = await this.invokeCustomResourceWithRetry(
      serviceToken,
      logicalId,
      'Create',
      (invocation) => ({
        RequestType: 'Create',
        RequestId: invocation.requestId,
        ResponseURL: invocation.responseURL,
        ResourceType: resourceType,
        LogicalResourceId: logicalId,
        StackId: invocation.stackId,
        ResourceProperties: this.stringifyProperties(properties, context?.typedPayloadLeaves),
      }),
      maskerOrIdentity(context?.maskSecrets),
      { properties },
      context?.customResourceStackId
    );

    const answeredId = respondedPhysicalId(cfnResponse);
    if (answeredId !== undefined) reportCreatedResource(logicalId, resourceType, answeredId);

    if (cfnResponse.Status === 'FAILED') {
      throw new Error(
        `Custom resource handler returned FAILED: ${maskHandlerText(cfnResponse.Reason || 'Unknown reason', context?.maskSecrets)}`
      );
    }

    const physicalId: string = answeredId ?? logicalId;
    reportCreatedResource(logicalId, resourceType, physicalId);
    const attributes: Record<string, unknown> = cfnResponse.Data || {};

    this.logger.debug(
      show(`Successfully created custom resource ${logicalId}: ${show(physicalId)}`)
    );

    // Do not mask NoEcho attributes here: Fn::GetAtt must deliver the clear value, as
    // CloudFormation does.
    return {
      physicalId,
      attributes,
      ...(cfnResponse.NoEcho === true && { noEchoAttributes: true }),
    };
  } catch (error) {
    markAuxiliaryFailure(error, logicalId);
    noteCustomResourceFailure(logicalId);
    const cause = error instanceof Error ? error : undefined;
    const wrapped = this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create custom resource ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
    const left = reportedCreatedResource(logicalId, resourceType);
    throw left === undefined
      ? wrapped
      : markCreatedBeforeFailure(wrapped, logicalId, resourceType, left.physicalId);
  }
}

export async function update(
  this: CustomResourceProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const end = beginUnknownSecretWriter();
  try {
    return await updateHandled.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  } finally {
    end();
  }
}

async function updateHandled(
  this: CustomResourceProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const show = maskerOrIdentity(context?.maskSecrets);
  this.logger.debug(
    show(`Updating custom resource ${logicalId}: ${show(physicalId)} (${resourceType})`)
  );

  const serviceToken = properties['ServiceToken'];

  if (!serviceToken) {
    throw new ProvisioningError(
      `ServiceToken is required for custom resource ${logicalId}`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  if (typeof serviceToken !== 'string') {
    throw new ProvisioningError(
      `Custom Resource ${logicalId}: ServiceToken is not a resolved string ARN (got ${typeof serviceToken}). ` +
        crUnresolvedTokenUpdateRemedy(),
      resourceType,
      logicalId,
      physicalId
    );
  }

  this.refuseResolvedSecret(logicalId, resourceType, properties, physicalId, previousProperties);

  try {
    const cfnResponse = await this.invokeCustomResourceWithRetry(
      serviceToken,
      logicalId,
      'Update',
      (invocation) => ({
        RequestType: 'Update',
        RequestId: invocation.requestId,
        ResponseURL: invocation.responseURL,
        ResourceType: resourceType,
        LogicalResourceId: logicalId,
        PhysicalResourceId: physicalId,
        StackId: invocation.stackId,
        ResourceProperties: this.stringifyProperties(properties, context?.typedPayloadLeaves),
        OldResourceProperties: this.stringifyProperties(
          previousProperties,
          context?.previousTypedPayloadLeaves
        ),
      }),
      maskerOrIdentity(context?.maskSecrets),
      { properties, previousProperties },
      context?.recordedCustomResourceStackId
    );

    if (cfnResponse.Status === 'FAILED') {
      throw new Error(
        `Custom resource handler returned FAILED: ${maskHandlerText(cfnResponse.Reason || 'Unknown reason', context?.maskSecrets)}`
      );
    }

    const newPhysicalId: string = respondedPhysicalId(cfnResponse) ?? physicalId;
    const wasReplaced: boolean = newPhysicalId !== physicalId;
    const attributes: Record<string, unknown> = cfnResponse.Data || {};

    this.logger.debug(
      show(
        `Successfully updated custom resource ${logicalId}: ${show(newPhysicalId)}${wasReplaced ? ' (replaced)' : ''}`
      )
    );

    return {
      physicalId: newPhysicalId,
      wasReplaced,
      ...(wasReplaced && { oldPhysicalIdLeftForCleanup: true as const }),
      attributes,
      ...(cfnResponse.NoEcho === true && { noEchoAttributes: true }),
    };
  } catch (error) {
    noteCustomResourceFailure(logicalId);
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update custom resource ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}
