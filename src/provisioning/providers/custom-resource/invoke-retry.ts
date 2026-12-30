import { maskHandlerText } from '../../../deployment/resource-secrets-scope.js';
import type { CustomResourceProvider } from '../custom-resource-provider.js';
import { awaitUpstreamReadiness } from '../../deferred-readiness.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { UNRENDERABLE } from '../../../state/lock-contention-message.js';
import {
  CR_S3_ENDPOINT_ENV,
  customResourceS3Endpoint,
  responsePresignClient,
  warnIfNodeHandlersCannotRespond,
} from '../custom-resource-response-endpoint.js';
import {
  withRetry,
  IAM_PROPAGATION_INITIAL_DELAY_MS,
  IAM_PROPAGATION_MAX_DELAY_MS,
} from '../../../deployment/retry.js';
import { startInterruptWatch, type InterruptWatch } from '../../interrupt-watch.js';
import { CUSTOM_RESOURCE_RESPONSE_PREFIX } from '../../../state/state-prefix.js';
import { ensureCustomResourceResponseExpirationOnce } from '../../../state/state-bucket-lifecycle.js';
import {
  isIamPropagationError,
  isMarkedNonRetryable,
  markNonRetryable,
} from '../../../deployment/retryable-errors.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import {
  type CfnCustomResourceResponse,
  asSentence,
  decodeInvokeLogTail,
} from './lambda-payload.js';
import {
  CR_TRANSIENT_AUTHZ_SIGNALS,
  CR_THROWN_AUTHZ_EXTRA_SIGNALS,
  CR_TRANSIENT_AUTHZ_LOG_SIGNALS,
  CR_LOG_TAIL_WARN_MAX_CHARS,
  CR_ERROR_CAUSE_MAX_DEPTH,
  customResourceRetryDelays,
} from './retry-policy.js';
import { hasHandlerLogOutput } from './response-body.js';
import { RESPONSE_URL_EXPIRES_IN_SECONDS } from './response-url-renewal.js';
import {
  ResourceDeadlineStoppedError,
  isResourceDeadlineStop,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';

/**
 * Never replay a throw after delivery: the handler may still be running and PUTs to that attempt's
 * response URL. Each retry needs a fresh one.
 */
export async function invokeCustomResourceWithRetry(
  this: CustomResourceProvider,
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
  const watch = startInterruptWatch(`Custom resource ${logicalId}`);
  // Mask BEFORE truncating, so a cut cannot leave half a secret.
  const shown = (text: string): string => (mask === undefined ? text : mask(text));
  try {
    // Must stay after the interrupt watch: an await before it leaves Ctrl-C dead.
    const stackId = await this.resolveSyntheticStackId(
      logicalId,
      operation,
      watch,
      recordedStackId
    );
    if (referenced !== undefined) {
      await awaitUpstreamReadiness(logicalId);
      await this.waitForReferencedLambdasActive(
        logicalId,
        serviceToken,
        referenced.properties,
        referenced.previousProperties,
        watch,
        mask
      );
    }
    // Separate budgets: thrown retries must not consume the FAILED-response retries.
    let preDeliveryRetries = 0;
    let failedResponseRetries = 0;

    for (let attempt = 0; ; attempt++) {
      throwIfDeadlineExpired();
      let delivered = false;
      let cfnResponse: CfnCustomResourceResponse;
      let logResult: string | undefined;
      let invocation:
        | { requestId: string; responseKey: string; responseURL: string; urlExpiresAt?: number }
        | undefined;

      try {
        invocation = await this.prepareInvocation(logicalId, watch, mask);
        throwIfDeadlineExpired();
        const request = buildRequest({ ...invocation, stackId });

        this.logger.debug(
          `Sending custom resource ${operation.toLowerCase()} request: ${serviceToken}`
        );

        const sent = await this.sendRequest(
          serviceToken,
          request,
          invocation.responseKey,
          logicalId,
          operation,
          () => {
            delivered = true;
          },
          mask,
          invocation.urlExpiresAt
        );
        cfnResponse = sent.response;
        logResult = sent.logResult;
      } catch (error) {
        if (!delivered && invocation !== undefined && isResourceDeadlineStop(error)) {
          await this.cleanupResponseObject(invocation.responseKey);
        }
        if (
          delivered ||
          preDeliveryRetries >= this.preDeliveryAuthzMaxRetries ||
          !this.isTransientAuthzThrow(error)
        ) {
          throw error;
        }
        const delayMs = Math.min(
          IAM_PROPAGATION_INITIAL_DELAY_MS * Math.pow(2, preDeliveryRetries),
          IAM_PROPAGATION_MAX_DELAY_MS
        );
        const failure = describeAwsFailure(error);
        this.logger.warn(
          `Custom resource ${operation} for ${logicalId} hit a transient IAM-authorization error ` +
            `before the request was delivered (attempt ${attempt + 1}/${this.preDeliveryAuthzMaxRetries + 1}): ` +
            `${asSentence(this.truncateReason(shown(failure.summary)))} ` +
            `Retrying in ${delayMs / 1000}s with a fresh response URL and RequestId.`
        );
        if (failure.redacted) {
          this.logger.debug(
            `Custom resource ${operation} for ${logicalId} pre-delivery failure detail: ${shown(failure.detail)}`
          );
        }
        // Sweep BEFORE the sleep so an interrupt cannot skip it.
        if (invocation !== undefined) {
          await this.cleanupResponseObject(invocation.responseKey);
        }
        preDeliveryRetries += 1;
        try {
          await this.sleepInterruptibly(delayMs, watch);
        } catch (stop) {
          if (stop instanceof ResourceDeadlineStoppedError) throwIfDeadlineExpired(error);
          throw stop;
        }
        continue;
      }

      const reasonIsAuthz =
        cfnResponse.Status === 'FAILED' && this.isTransientAuthzFailure(cfnResponse.Reason);
      const logTail =
        cfnResponse.Status === 'FAILED' && !reasonIsAuthz
          ? decodeInvokeLogTail(logResult)
          : undefined;
      const logAuthzMatch =
        logTail === undefined ? undefined : this.findTransientAuthzLogLine(logTail);

      if (
        cfnResponse.Status === 'FAILED' &&
        failedResponseRetries < this.transientAuthzMaxRetries &&
        (reasonIsAuthz || logAuthzMatch !== undefined)
      ) {
        failedResponseRetries += 1;
        this.logger.warn(
          `Custom resource ${operation} for ${logicalId} returned a transient IAM-authorization FAILED ` +
            `(attempt ${attempt + 1}/${this.transientAuthzMaxRetries + 1}): ${this.truncateReason(cfnResponse.Reason === undefined ? undefined : maskHandlerText(cfnResponse.Reason, mask))}. ` +
            (logAuthzMatch === undefined
              ? ''
              : `The handler's reason carried no authorization wording; the denial was found in the backing function's log: ${this.truncateReason(maskHandlerText(logAuthzMatch.line, mask))}. `) +
            `Recycling the backing function's execution environment and retrying so its next cold start picks up the propagated policy.`
        );
        await this.recycleBackingFunctionExecEnv(serviceToken, logicalId, mask);
        continue;
      }

      // Fold in only the matched signal phrase, never the log line: the reason is persisted and
      // logs may hold secrets.
      if (cfnResponse.Status === 'FAILED' && logAuthzMatch !== undefined) {
        return {
          ...cfnResponse,
          Reason:
            `${maskHandlerText(cfnResponse.Reason ?? 'Unknown reason', mask)} ` +
            `[cdkd: the reason carried no authorization wording, but the backing function's ` +
            `invocation log matched the IAM-authorization signal "${logAuthzMatch.signal}" — ` +
            `see the cdkd warning for the log line, or the function's CloudWatch log group]`,
        };
      }

      // Log tail is warn-only, never added to the persisted reason: it may hold secrets.
      if (logTail !== undefined && hasHandlerLogOutput(logTail)) {
        this.logger.warn(
          `Custom resource ${operation} for ${logicalId} failed and cdkd could not classify ` +
            `the reason. Log tail from the DISPATCH invocation (for the CDK Provider ` +
            `framework's async pattern the failure may have occurred in a later execution, ` +
            `whose log this is not):\n` +
            this.truncateReason(maskHandlerText(logTail, mask), CR_LOG_TAIL_WARN_MAX_CHARS)
        );
      }

      return cfnResponse;
    }
  } finally {
    watch.dispose();
  }
}

/**
 * Deliberately narrower than isRetryableTransientError: re-invoking on other failures masks real
 * handler bugs.
 */
export function isTransientAuthzFailure(
  this: CustomResourceProvider,
  reason: string | undefined
): boolean {
  if (!reason) return false;
  const lower = reason.toLowerCase();
  return CR_TRANSIENT_AUTHZ_SIGNALS.some((p) => lower.includes(p));
}

/**
 * A match replays Invoke/Publish: admit only rejections decided before the handler can run (no
 * throttles, 5xx, timeouts).
 */
export function isTransientAuthzThrow(this: CustomResourceProvider, error: unknown): boolean {
  if (isMarkedNonRetryable(error)) return false;

  let current: unknown = error;
  for (let depth = 0; depth < CR_ERROR_CAUSE_MAX_DEPTH && current != null; depth++) {
    const message =
      current instanceof Error ? current.message : typeof current === 'string' ? current : '';
    if (message !== '') {
      const lower = message.toLowerCase();
      if (
        isIamPropagationError(message) ||
        CR_THROWN_AUTHZ_EXTRA_SIGNALS.some((p) => lower.includes(p))
      ) {
        return true;
      }
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function findTransientAuthzLogLine(
  this: CustomResourceProvider,
  logTail: string | undefined
): { line: string; signal: string } | undefined {
  if (!logTail) return undefined;
  for (const line of logTail.split('\n')) {
    const lower = line.toLowerCase();
    const signal = CR_TRANSIENT_AUTHZ_LOG_SIGNALS.find((p) => lower.includes(p));
    if (signal !== undefined) {
      return { line: line.trim(), signal };
    }
  }
  return undefined;
}

export function truncateReason(
  this: CustomResourceProvider,
  reason: string | undefined,
  max = 200
): string {
  // Sanitize BEFORE slicing, so truncation cannot re-expose a neutralized escape.
  const r = displaySafe(reason ?? 'Unknown reason');
  return r.length > max ? `${r.slice(0, max)}...` : r;
}

export async function generateResponseURL(
  this: CustomResourceProvider,
  responseKey: string,
  logicalId: string,
  watch: InterruptWatch,
  mask: MaskerFn | undefined
): Promise<string> {
  if (!this.responseBucket) {
    return 'https://localhost/cfn-response-not-configured';
  }

  // Validate before the placeholder PUT, so a malformed value leaves no object behind.
  try {
    customResourceS3Endpoint();
  } catch (error) {
    throw markNonRetryable(error as Error);
  }

  // The pre-signed URL's host is region-specific: sign for the bucket's actual region, not the
  // deploy region.
  await this.ensureResponseClient();

  const bucket = this.responseBucket;
  // Deliberately not awaited: no custom resource waits on it, and the promise never rejects.
  if (this.responsePrefix === CUSTOM_RESOURCE_RESPONSE_PREFIX) {
    void ensureCustomResourceResponseExpirationOnce(this.s3Client, bucket, this.logger);
  }
  try {
    await withRetry(
      () =>
        this.s3Client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: responseKey,
            Body: '',
            ContentLength: 0,
            ContentType: 'application/json',
          })
        ),
      `${logicalId} (custom-resource response placeholder)`,
      {
        stopAtResourceDeadline: true,
        logger: this.logger,
        isInterrupted: watch.isInterrupted,
        onInterrupted: watch.onInterrupted,
        sleep: customResourceRetryDelays.sleep,
      }
    );
  } catch (error) {
    // Non-retryable, so the invoke loop does not add a second retry budget.
    if (error instanceof Error) throw markNonRetryable(error);
    const failure = describeAwsFailure(error);
    this.logger.debug(
      maskerOrIdentity(mask)(`Response placeholder PutObject failure detail: ${failure.detail}`)
    );
    throw markNonRetryable(new Error(failure.summary));
  }

  return await this.presignResponseURL(responseKey);
}

/** Signs only: the placeholder PUT must never run again once the handler may have answered. */
export async function presignResponseURL(
  this: CustomResourceProvider,
  responseKey: string
): Promise<string> {
  const signingEndpoint = customResourceS3Endpoint();
  // No ContentType, so any the handler sends is accepted.
  const command = new PutObjectCommand({
    Bucket: this.responseBucket,
    Key: responseKey,
  });

  // The host is part of the signature: sign for the override endpoint, never rewrite the URL.
  let signer = this.s3Client;
  if (signingEndpoint !== undefined) {
    signer = await responsePresignClient(this.s3Client, signingEndpoint);
    warnIfNodeHandlersCannotRespond(signingEndpoint, this.logger);
    // Log the origin only: the URL itself is a bearer credential.
    this.logger.debug(
      safeMsg`Signing the custom resource ResponseURL for ${CR_S3_ENDPOINT_ENV} (${signingEndpoint.origin})`
    );
  }
  const presignedUrl = await getSignedUrl(signer, command, {
    expiresIn: RESPONSE_URL_EXPIRES_IN_SECONDS,
  });

  this.logger.debug(
    `Generated pre-signed URL for response: s3://${
      displaySafe(this.responseBucket ?? '', { asciiOnly: true }) || UNRENDERABLE
    }/${displaySafe(responseKey)}`
  );
  return presignedUrl;
}
