import { LambdaClient, type InvocationResponse } from '@aws-sdk/client-lambda';
import { SNSClient } from '@aws-sdk/client-sns';
import { S3Client } from '@aws-sdk/client-s3';
import { type ConsoleLogger, getLogger } from '../../utils/logger.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { IAM_PROPAGATION_MAX_RETRIES } from '../../deployment/retry.js';
import type { InterruptWatch } from '../interrupt-watch.js';
import { CUSTOM_RESOURCE_RESPONSE_PREFIX } from '../../state/state-prefix.js';
import { type DeleteContext } from '../region-check.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceDeleteResult,
  ResourceImportInput,
  ResourceImportResult,
  CreateContext,
  UpdateContext,
} from '../../types/resource.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import type {
  CfnCustomResourceResponse,
  CustomResourceProviderConfig,
} from './custom-resource/lambda-payload.js';
import type { ResponseUrlRenewal } from './custom-resource/response-url-renewal.js';
import type { WaiterRejections } from './custom-resource/lambda-waiter.js';
import {
  CR_AUTHZ_MAX_RETRIES_DEFAULT,
  CR_AUTHZ_MAX_RETRIES_CEILING,
} from './custom-resource/retry-policy.js';
import {
  getMinResourceTimeoutMs,
  setResponseBucket,
  replaceS3Client,
  ensureResponseClient,
  resolveSyntheticStackId,
  wrapCaughtError,
  create,
  createPreflight,
  update,
} from './custom-resource/create-update.js';
import {
  deleteImpl,
  refuseResolvedSecret,
  isSnsServiceToken,
  isBackingLambdaGone,
} from './custom-resource/delete.js';
import {
  invokeCustomResourceWithRetry,
  isTransientAuthzFailure,
  isTransientAuthzThrow,
  findTransientAuthzLogLine,
  truncateReason,
  generateResponseURL,
  presignResponseURL,
} from './custom-resource/invoke-retry.js';
import {
  recycleBackingFunctionExecEnv,
  recycleAndRestore,
  readOriginalDescription,
  waitForBackingFunctionUpdated,
  describeRecycleFailure,
  debugWaiterRejections,
} from './custom-resource/recycle.js';
import {
  sendRequest,
  waitForBackingLambdaReady,
  waitForReferencedLambdasActive,
  publishToSns,
  invokeLambda,
} from './custom-resource/dispatch.js';
import { beginUnknownSecretWriter } from '../secret-written-versions.js';
import {
  getCustomResourceResponse,
  prepareInvocation,
  pollS3Response,
  getResponseKey,
  cleanupResponseObject,
  stringifyProperties,
  sleep,
  sleepInterruptibly,
  importImpl,
} from './custom-resource/response.js';

export {
  CR_NO_PROPERTIES_SKIP_REASON,
  CR_NO_SERVICE_TOKEN_SKIP_REASON,
  CR_MASKED_SERVICE_TOKEN_SKIP_REASON,
  CR_NOECHO_PROPERTIES_SKIP_REASON,
  CR_MASKED_PROPERTIES_SKIP_REASON,
  CR_REFERENCE_SERVICE_TOKEN_SKIP_REASON,
  CR_DELETE_INVOKE_FAILED_SKIP_REASON,
  CR_DELETE_HANDLER_FAILED_SKIP_REASON,
  CR_BACKING_LAMBDA_GONE_SKIP_REASON,
} from './custom-resource/delete-skip-reasons.js';
export type { CustomResourceProviderConfig } from './custom-resource/lambda-payload.js';
export {
  waitForLambdaFunctionActive,
  collectReferencedLambdaFunctionArns,
} from './custom-resource/lambda-waiter.js';
export { customResourceRetryDelays } from './custom-resource/retry-policy.js';

export class CustomResourceProvider implements ResourceProvider {
  lambdaClient: LambdaClient;
  snsClient: SNSClient;
  s3Client: S3Client;
  logger: ConsoleLogger = getLogger().child('CustomResourceProvider');
  responseBucket: string | undefined;
  responsePrefix: string;

  responseClientResolved = false;
  responseClientResolveInFlight: Promise<void> | null = null;
  // setResponseBucket bumps the generation so an in-flight probe cannot commit a stale client.
  responseClientGeneration = 0;

  /** Only an owned client may be destroy()ed, never the shared AwsClients.s3. */
  ownsS3Client = false;

  /**
   * Serialise recycles per function, or a concurrent one saves the recycle marker as the original
   * Description.
   */
  readonly recycleChains = new Map<string, Promise<void>>();

  /** Last non-marker Description, so a recycle after a failed restore still restores the original. */
  readonly originalDescriptions = new Map<string, string>();

  /**
   * An outer retry mints a new response URL and strands the first Lambda response, so this
   * provider must do its own transient-error retries.
   */
  readonly disableOuterRetry = true;

  readonly SYNC_RESPONSE_TIMEOUT_MS = 30_000;
  readonly asyncResponseTimeoutMs: number;
  private static readonly DEFAULT_ASYNC_RESPONSE_TIMEOUT_MS = 3_600_000;
  readonly INITIAL_POLL_INTERVAL_MS = 2_000;
  readonly MAX_POLL_INTERVAL_MS = 30_000;

  /**
   * Keep small: each retry re-runs the user's handler. 0 disables only this re-invoke, not the
   * pre-delivery or PutObject retries.
   */
  readonly transientAuthzMaxRetries: number = (() => {
    const raw = process.env['CDKD_CR_AUTHZ_MAX_RETRIES'];
    if (raw === undefined || raw === '') return CR_AUTHZ_MAX_RETRIES_DEFAULT;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return CR_AUTHZ_MAX_RETRIES_DEFAULT;
    const clamped = Math.min(Math.floor(n), CR_AUTHZ_MAX_RETRIES_CEILING);
    if (clamped !== n) {
      this.logger.warn(
        `CDKD_CR_AUTHZ_MAX_RETRIES=${raw} is out of range; using ${clamped} ` +
          `(whole numbers, at most ${CR_AUTHZ_MAX_RETRIES_CEILING} — each retry re-invokes the ` +
          `custom resource handler).`
      );
    }
    return clamped;
  })();

  /**
   * These retries never re-run the handler only because isTransientAuthzThrow admits front-door
   * rejections only; `delivered === false` is not enough.
   */
  readonly preDeliveryAuthzMaxRetries: number = IAM_PROPAGATION_MAX_RETRIES;

  /**
   * Captured with the clients: a call-time global read can return a sibling stack's region under
   * --stack-concurrency.
   */
  readonly configuredRegion: string | undefined;

  constructor(config?: CustomResourceProviderConfig) {
    const awsClients = getAwsClients();
    this.lambdaClient = awsClients.lambda;
    this.snsClient = awsClients.sns;
    this.s3Client = awsClients.s3;
    this.configuredRegion = awsClients.configuredRegion;
    this.responseBucket = config?.responseBucket;
    this.responsePrefix = config?.responsePrefix ?? CUSTOM_RESOURCE_RESPONSE_PREFIX;
    this.asyncResponseTimeoutMs =
      config?.asyncResponseTimeoutMs ?? CustomResourceProvider.DEFAULT_ASYNC_RESPONSE_TIMEOUT_MS;
  }

  getMinResourceTimeoutMs(): number {
    return getMinResourceTimeoutMs.call(this);
  }

  setResponseBucket(bucket: string): void {
    return setResponseBucket.call(this, bucket);
  }

  replaceS3Client(replacement: S3Client): void {
    return replaceS3Client.call(this, replacement);
  }

  ensureResponseClient(): Promise<void> {
    return ensureResponseClient.call(this);
  }

  resolveSyntheticStackId(
    logicalId: string,
    operation: string,
    watch: InterruptWatch,
    recorded?: string
  ): Promise<string> {
    return resolveSyntheticStackId.call(this, logicalId, operation, watch, recorded);
  }

  wrapCaughtError(
    mask: MaskerFn | undefined,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    return wrapCaughtError.call(this, mask, error, build);
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const end = beginUnknownSecretWriter();
    try {
      return await create.call(this, logicalId, resourceType, properties, context);
    } finally {
      end();
    }
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): string {
    return createPreflight.call(this, logicalId, resourceType, properties, context);
  }

  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return update.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    const end = beginUnknownSecretWriter();
    try {
      return await deleteImpl.call(this, logicalId, physicalId, resourceType, properties, context);
    } finally {
      end();
    }
  }

  refuseResolvedSecret(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    physicalId?: string,
    previousProperties?: Record<string, unknown>
  ): void {
    return refuseResolvedSecret.call(
      this,
      logicalId,
      resourceType,
      properties,
      physicalId,
      previousProperties
    );
  }

  isSnsServiceToken(serviceToken: string): boolean {
    return isSnsServiceToken.call(this, serviceToken);
  }

  isBackingLambdaGone(serviceToken: string): Promise<boolean> {
    return isBackingLambdaGone.call(this, serviceToken);
  }

  invokeCustomResourceWithRetry(
    serviceToken: string,
    logicalId: string,
    operation: string,
    buildRequest: (invocation: {
      requestId: string;
      responseKey: string;
      responseURL: string;
      stackId: string;
    }) => Record<string, unknown>,
    mask: MaskerFn | undefined,
    referenced?: {
      properties: Record<string, unknown>;
      previousProperties?: Record<string, unknown>;
    },
    recordedStackId?: string
  ): Promise<CfnCustomResourceResponse> {
    return invokeCustomResourceWithRetry.call(
      this,
      serviceToken,
      logicalId,
      operation,
      buildRequest,
      mask,
      referenced,
      recordedStackId
    );
  }

  isTransientAuthzFailure(reason: string | undefined): boolean {
    return isTransientAuthzFailure.call(this, reason);
  }

  isTransientAuthzThrow(error: unknown): boolean {
    return isTransientAuthzThrow.call(this, error);
  }

  findTransientAuthzLogLine(
    logTail: string | undefined
  ): { line: string; signal: string } | undefined {
    return findTransientAuthzLogLine.call(this, logTail);
  }

  truncateReason(reason: string | undefined, max = 200): string {
    return truncateReason.call(this, reason, max);
  }

  recycleBackingFunctionExecEnv(
    serviceToken: string,
    logicalId: string,
    mask: MaskerFn | undefined
  ): Promise<void> {
    return recycleBackingFunctionExecEnv.call(this, serviceToken, logicalId, mask);
  }

  recycleAndRestore(
    serviceToken: string,
    key: string,
    logicalId: string,
    mask: MaskerFn | undefined
  ): Promise<void> {
    return recycleAndRestore.call(this, serviceToken, key, logicalId, mask);
  }

  readOriginalDescription(
    serviceToken: string,
    key: string,
    logicalId: string,
    mask: MaskerFn | undefined
  ): Promise<string | undefined> {
    return readOriginalDescription.call(this, serviceToken, key, logicalId, mask);
  }

  waitForBackingFunctionUpdated(
    serviceToken: string,
    rejections: WaiterRejections,
    maxWaitTime = 120
  ): Promise<void> {
    return waitForBackingFunctionUpdated.call(this, serviceToken, rejections, maxWaitTime);
  }

  describeRecycleFailure(
    error: unknown,
    rejections: WaiterRejections,
    mask: MaskerFn | undefined
  ): string {
    return describeRecycleFailure.call(this, error, rejections, mask);
  }

  debugWaiterRejections(logicalId: string, rejections: WaiterRejections): void {
    return debugWaiterRejections.call(this, logicalId, rejections);
  }

  sendRequest(
    serviceToken: string,
    request: Record<string, unknown>,
    responseKey: string,
    logicalId: string,
    operation: string,
    onDelivered: () => void,
    mask: MaskerFn | undefined,
    urlExpiresAt?: number
  ): Promise<{ response: CfnCustomResourceResponse; logResult?: string }> {
    return sendRequest.call(
      this,
      serviceToken,
      request,
      responseKey,
      logicalId,
      operation,
      onDelivered,
      mask,
      urlExpiresAt
    );
  }

  waitForBackingLambdaReady(
    serviceToken: string,
    logicalId: string,
    mask: MaskerFn | undefined
  ): Promise<void> {
    return waitForBackingLambdaReady.call(this, serviceToken, logicalId, mask);
  }

  waitForReferencedLambdasActive(
    logicalId: string,
    serviceToken: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown> | undefined,
    watch: InterruptWatch,
    mask: MaskerFn | undefined
  ): Promise<void> {
    return waitForReferencedLambdasActive.call(
      this,
      logicalId,
      serviceToken,
      properties,
      previousProperties,
      watch,
      mask
    );
  }

  publishToSns(topicArn: string, request: Record<string, unknown>): Promise<void> {
    return publishToSns.call(this, topicArn, request);
  }

  invokeLambda(
    serviceToken: string,
    request: Record<string, unknown>
  ): Promise<InvocationResponse> {
    return invokeLambda.call(this, serviceToken, request);
  }

  getCustomResourceResponse(
    lambdaResponse: InvocationResponse,
    responseKey: string,
    logicalId: string,
    operation: string,
    mask: MaskerFn | undefined,
    resourceType?: string,
    renewal?: ResponseUrlRenewal,
    properties?: unknown
  ): Promise<CfnCustomResourceResponse> {
    return getCustomResourceResponse.call(
      this,
      lambdaResponse,
      responseKey,
      logicalId,
      operation,
      mask,
      resourceType,
      renewal,
      properties
    );
  }

  prepareInvocation(
    logicalId: string,
    watch: InterruptWatch,
    mask: MaskerFn | undefined
  ): Promise<{
    requestId: string;
    responseKey: string;
    responseURL: string;
    urlExpiresAt: number;
  }> {
    return prepareInvocation.call(this, logicalId, watch, mask);
  }

  generateResponseURL(
    responseKey: string,
    logicalId: string,
    watch: InterruptWatch,
    mask: MaskerFn | undefined
  ): Promise<string> {
    return generateResponseURL.call(this, responseKey, logicalId, watch, mask);
  }

  presignResponseURL(responseKey: string): Promise<string> {
    return presignResponseURL.call(this, responseKey);
  }

  pollS3Response(
    responseKey: string,
    logicalId: string,
    operation: string,
    timeoutMs: number = this.SYNC_RESPONSE_TIMEOUT_MS,
    useBackoff: boolean = false,
    uploadRefused: boolean = false,
    cutShort: boolean = false,
    mask?: MaskerFn,
    renewal?: ResponseUrlRenewal
  ): Promise<CfnCustomResourceResponse> {
    return pollS3Response.call(
      this,
      responseKey,
      logicalId,
      operation,
      timeoutMs,
      useBackoff,
      uploadRefused,
      cutShort,
      mask,
      renewal
    );
  }

  getResponseKey(requestId: string): string {
    return getResponseKey.call(this, requestId);
  }

  cleanupResponseObject(responseKey: string): Promise<void> {
    return cleanupResponseObject.call(this, responseKey);
  }

  stringifyProperties(
    properties: Record<string, unknown>,
    typedLeaves?: readonly (readonly (string | number)[])[]
  ): Record<string, unknown> {
    return stringifyProperties.call(this, properties, typedLeaves);
  }

  sleep(ms: number): Promise<void> {
    return sleep.call(this, ms);
  }

  sleepInterruptibly(ms: number, watch: InterruptWatch): Promise<void> {
    return sleepInterruptibly.call(this, ms, watch);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }
}
