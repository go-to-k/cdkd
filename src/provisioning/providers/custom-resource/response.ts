import { maskHandlerText } from '../../../deployment/resource-secrets-scope.js';
import type { CustomResourceProvider } from '../custom-resource-provider.js';
import { resolvedResourceTimeoutMs, sdkWaitCapMs } from '../../resource-timeout-registry.js';
import type { InvocationResponse } from '@aws-sdk/client-lambda';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { UNRENDERABLE } from '../../../state/lock-contention-message.js';
import type { InterruptWatch } from '../../interrupt-watch.js';
import {
  purgeNoncurrentKeyVersions,
  CUSTOM_RESOURCE_RESPONSE_OBJECT_DESCRIPTION,
} from '../../../state/s3-noncurrent-version-purge.js';
import type { ResourceImportInput, ResourceImportResult } from '../../../types/resource.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import {
  type CfnCustomResourceResponse,
  parseLambdaPayload,
  decodeInvokeLogTail,
} from './lambda-payload.js';
import { CR_LOG_TAIL_WARN_MAX_CHARS, customResourceRetryDelays } from './retry-policy.js';
import {
  type PayloadCoordinate,
  serializeResourceProperties,
} from '../../custom-resource-payload-types.js';
import {
  hasHandlerLogOutput,
  parseCfnResponseBody,
  describeCfnResponseBody,
} from './response-body.js';
import {
  carriesResponseUploadRefusal,
  RESPONSE_UPLOAD_REFUSAL_HINT,
  RESPONSE_UPLOAD_TIMEOUT_POINTER,
  tailCarriesResponseUploadRefusal,
} from './response-upload-refusal.js';
import { responseUrlExpiresAt, type ResponseUrlRenewal } from './response-url-renewal.js';
import {
  ResourceDeadlineStoppedError,
  continueAfterDeadline,
} from '../../../deployment/resource-deadline.js';

/** The wait for an asynchronous handler ended early, to fit the enclosing deadline. */
export class ResponseWaitCutShortError extends Error {}

export async function getCustomResourceResponse(
  this: CustomResourceProvider,
  lambdaResponse: InvocationResponse,
  responseKey: string,
  logicalId: string,
  operation: string,
  mask: MaskerFn | undefined,
  resourceType?: string,
  renewal?: ResponseUrlRenewal
): Promise<CfnCustomResourceResponse> {
  const asyncResponseTimeoutMs =
    resourceType === undefined
      ? this.asyncResponseTimeoutMs
      : sdkWaitCapMs(resourceType, this.asyncResponseTimeoutMs);
  const cutShort =
    resourceType !== undefined &&
    asyncResponseTimeoutMs <
      Math.max(this.asyncResponseTimeoutMs, resolvedResourceTimeoutMs(resourceType) ?? 0);
  if (lambdaResponse.FunctionError) {
    const errorPayload = lambdaResponse.Payload
      ? Buffer.from(lambdaResponse.Payload).toString()
      : 'Unknown';
    // Warn only, never in the thrown message: that is persisted, and a log tail may hold secrets.
    const logTail = decodeInvokeLogTail(lambdaResponse.LogResult);
    if (logTail !== undefined && hasHandlerLogOutput(logTail)) {
      this.logger.warn(
        `Backing function log tail for ${logicalId} (${operation}):\n` +
          this.truncateReason(maskHandlerText(logTail, mask), CR_LOG_TAIL_WARN_MAX_CHARS)
      );
    }
    // Append only the constant hint, never matched output: the thrown message is persisted.
    const uploadRefused =
      // The handler already failed, so a 400 here only adds the hint.
      carriesResponseUploadRefusal(errorPayload, true) ||
      tailCarriesResponseUploadRefusal(logTail, renewal?.expired);
    throw new Error(
      `Lambda function error (${lambdaResponse.FunctionError}): ${maskHandlerText(errorPayload, mask)}` +
        (uploadRefused ? `\n${RESPONSE_UPLOAD_REFUSAL_HINT}` : '')
    );
  }

  let hasDirectPayload = false;
  try {
    const payload = parseLambdaPayload(lambdaResponse.Payload, mask);

    if (
      'Status' in payload &&
      (payload['Status'] === 'SUCCESS' || payload['Status'] === 'FAILED')
    ) {
      this.logger.debug(`Got direct cfn-response from Lambda for ${logicalId}`);
      await this.cleanupResponseObject(responseKey);
      return payload as unknown as CfnCustomResourceResponse;
    }

    if (payload.PhysicalResourceId || payload.Data) {
      this.logger.debug(`Got simple handler response from Lambda for ${logicalId}`);
      await this.cleanupResponseObject(responseKey);
      const result: CfnCustomResourceResponse = {
        Status: 'SUCCESS',
      };
      if (payload.PhysicalResourceId) {
        result.PhysicalResourceId = payload.PhysicalResourceId;
      }
      if (payload.Data) {
        result.Data = payload.Data;
      }
      // Must carry NoEcho or secret Data is persisted in clear; `=== true` because handler output
      // is untrusted.
      if (payload.NoEcho === true) {
        result.NoEcho = true;
      }
      return result;
    }

    hasDirectPayload = Object.keys(payload).length > 0;
  } catch {
    // Never log this error: its message can quote unmasked payload values.
    this.logger.debug(`Lambda payload parse failed for ${logicalId}, checking S3 response`);
  }

  if (!this.responseBucket) {
    this.logger.warn(
      `No response bucket configured for custom resource ${logicalId}. ` +
        `The Lambda handler likely uses cfn-response module which sends to ResponseURL. ` +
        `Configure --state-bucket to enable S3-based response handling.`
    );
    return {
      Status: 'SUCCESS',
      PhysicalResourceId: logicalId,
    };
  }

  // A logged upload refusal from a returned handler cannot land later: wait only the sync window
  // (not for Provider framework).
  const uploadRefused = tailCarriesResponseUploadRefusal(
    decodeInvokeLogTail(lambdaResponse.LogResult),
    renewal?.expired
  );
  const isAsyncPattern = !hasDirectPayload && !uploadRefused;
  if (uploadRefused) {
    this.logger.debug(
      safeMsg`Custom resource ${logicalId}: the handler's log shows its response upload was refused`
    );
  } else if (isAsyncPattern) {
    this.logger.debug(
      `Custom resource ${logicalId} uses async Provider framework. ` +
        `Waiting up to ${Math.round(asyncResponseTimeoutMs / 60_000)} minutes.`
    );
  } else {
    this.logger.debug(`Waiting for S3 response from Lambda for ${logicalId} (${operation})`);
  }

  const timeoutMs = isAsyncPattern ? asyncResponseTimeoutMs : this.SYNC_RESPONSE_TIMEOUT_MS;
  return await this.pollS3Response(
    responseKey,
    logicalId,
    operation,
    timeoutMs,
    isAsyncPattern,
    uploadRefused,
    isAsyncPattern && cutShort,
    mask,
    ...(isAsyncPattern && renewal !== undefined ? [renewal] : [])
  );
}

/**
 * Request id, response key and URL must come from one step, or cdkd polls a key the handler never
 * writes.
 */
export async function prepareInvocation(
  this: CustomResourceProvider,
  logicalId: string,
  watch: InterruptWatch,
  mask: MaskerFn | undefined
): Promise<{
  requestId: string;
  responseKey: string;
  responseURL: string;
  urlExpiresAt: number;
}> {
  const requestId = `cdkd-${Date.now()}-${Math.random().toString(36).substring(7)}`;
  const responseKey = this.getResponseKey(requestId);
  const urlExpiresAt = await responseUrlExpiresAt(this.s3Client);
  const responseURL = await this.generateResponseURL(responseKey, logicalId, watch, mask);
  return { requestId, responseKey, responseURL, urlExpiresAt };
}

export async function pollS3Response(
  this: CustomResourceProvider,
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
  const startTime = Date.now();
  let currentInterval = this.INITIAL_POLL_INTERVAL_MS;
  let pollCount = 0;

  let interrupted = false;
  const sigintHandler = () => {
    interrupted = true;
  };
  process.on('SIGINT', sigintHandler);

  try {
    while (Date.now() - startTime < timeoutMs) {
      if (interrupted) {
        await this.cleanupResponseObject(responseKey);
        process.removeListener('SIGINT', sigintHandler);
        throw new Error(`Custom resource ${logicalId} interrupted by user`);
      }

      pollCount++;
      try {
        const response = await this.s3Client.send(
          new GetObjectCommand({
            Bucket: this.responseBucket!,
            Key: responseKey,
          })
        );

        const body = await response.Body?.transformToString();
        if (body && body.length > 0) {
          // Never log the body: its `Data` can hold handler-generated secrets.
          const parsed = parseCfnResponseBody(body);
          this.logger.debug(
            `Got S3 response for ${logicalId}: ${describeCfnResponseBody(body, parsed, mask)}`
          );

          if (parsed.kind === 'envelope') {
            const cfnResponse = parsed.response;

            if (cfnResponse.Status === 'SUCCESS' || cfnResponse.Status === 'FAILED') {
              await this.cleanupResponseObject(responseKey);
              return cfnResponse;
            }
          } else {
            this.logger.debug(`S3 response not yet valid JSON for ${logicalId}, retrying...`);
          }
        }
      } catch (error) {
        const err = error as { name?: string };
        if (err.name !== 'NoSuchKey') {
          this.logger.debug(`Error reading S3 response for ${logicalId}: ${err.name}`);
        }
      }

      await renewal?.renewIfDue(() => interrupted || Date.now() - startTime >= timeoutMs);
      await this.sleep(currentInterval);

      if (useBackoff) {
        currentInterval = Math.min(currentInterval * 1.5, this.MAX_POLL_INTERVAL_MS);

        if (pollCount % 10 === 0) {
          const elapsedSec = Math.round((Date.now() - startTime) / 1000);
          this.logger.info(
            `Still waiting for async custom resource ${logicalId} (${operation})... ` +
              `${elapsedSec}s elapsed, polling every ${Math.round(currentInterval / 1000)}s`
          );
        }
      }
    }

    await this.cleanupResponseObject(responseKey);

    const elapsedMin = Math.round((Date.now() - startTime) / 60_000);
    throw new (cutShort ? ResponseWaitCutShortError : Error)(
      `Timeout waiting for custom resource response for ${logicalId} (${operation}) ` +
        `after ${elapsedMin} minutes. ` +
        (useBackoff
          ? `The async custom resource handler (Provider framework with isCompleteHandler) did not complete within the timeout. ` +
            `Check the Step Functions execution and isCompleteHandler Lambda logs for errors.`
          : `The Lambda handler may not be sending a response to ResponseURL.`) +
        `\n${uploadRefused ? RESPONSE_UPLOAD_REFUSAL_HINT : RESPONSE_UPLOAD_TIMEOUT_POINTER}`
    );
  } catch (error) {
    if (error instanceof ResourceDeadlineStoppedError) {
      await this.cleanupResponseObject(responseKey);
    }
    throw error;
  } finally {
    process.removeListener('SIGINT', sigintHandler);
  }
}

export function getResponseKey(this: CustomResourceProvider, requestId: string): string {
  return `${this.responsePrefix}/${requestId}.json`;
}

/**
 * The state bucket is versioned: DeleteObject alone leaves the response (possibly secrets)
 * readable by VersionId.
 */
export async function cleanupResponseObject(
  this: CustomResourceProvider,
  responseKey: string
): Promise<void> {
  await continueAfterDeadline(() => cleanupResponseObjectNow.call(this, responseKey));
}

async function cleanupResponseObjectNow(
  this: CustomResourceProvider,
  responseKey: string
): Promise<void> {
  if (!this.responseBucket) return;
  const bucket = this.responseBucket;

  // Must never throw: cleanup runs from `finally` blocks and the timeout path.
  try {
    await this.s3Client.send(
      new DeleteObjectCommand({
        Bucket: bucket,
        Key: responseKey,
      })
    );
  } catch (error) {
    this.logger.debug(
      `Failed to delete custom-resource response object s3://${
        displaySafe(bucket, { asciiOnly: true }) || UNRENDERABLE
      }/${displaySafe(responseKey)}; ` +
        `it remains as a current object. Underlying error: ` +
        `${displaySafe(describeAwsFailure(error).detail) || UNRENDERABLE}`
    );
  }

  await purgeNoncurrentKeyVersions(this.s3Client, bucket, [responseKey], {
    logger: this.logger,
    objectDescription: CUSTOM_RESOURCE_RESPONSE_OBJECT_DESCRIPTION,
  });
}

/**
 * CloudFormation delivers template numbers/booleans as strings, but Fn::GetAtt values
 * (`typedLeaves`) keep their JSON type.
 */
export function stringifyProperties(
  this: CustomResourceProvider,
  properties: Record<string, unknown>,
  typedLeaves?: readonly PayloadCoordinate[]
): Record<string, unknown> {
  return serializeResourceProperties(properties, typedLeaves);
}

export function sleep(this: CustomResourceProvider, ms: number): Promise<void> {
  return customResourceRetryDelays.sleep(ms);
}

export async function sleepInterruptibly(
  this: CustomResourceProvider,
  ms: number,
  watch: InterruptWatch
): Promise<void> {
  let remaining = ms;
  while (remaining > 0) {
    if (watch.isInterrupted()) throw watch.onInterrupted();
    const chunk = Math.min(1_000, remaining);
    await this.sleep(chunk);
    remaining -= chunk;
  }
  if (watch.isInterrupted()) throw watch.onInterrupted();
}

// eslint-disable-next-line @typescript-eslint/require-await -- explicit-override-only intentionally has no AWS calls
export async function importImpl(
  this: CustomResourceProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    return { physicalId: input.knownPhysicalId, attributes: {} };
  }
  return null;
}
