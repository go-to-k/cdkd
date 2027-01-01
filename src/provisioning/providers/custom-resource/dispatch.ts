import type { CustomResourceProvider } from '../custom-resource-provider.js';
import {
  InvokeCommand,
  GetFunctionConfigurationCommand,
  waitUntilFunctionActiveV2,
  waitUntilFunctionUpdatedV2,
  type InvocationResponse,
} from '@aws-sdk/client-lambda';
import { ListSubscriptionsByTopicCommand, PublishCommand } from '@aws-sdk/client-sns';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { InterruptWatch } from '../../interrupt-watch.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import type { CfnCustomResourceResponse } from './lambda-payload.js';
import {
  WaiterRejections,
  observingLambdaClient,
  describeWaiterFailure,
  waitForLambdaFunctionActive,
  REFERENCED_LAMBDA_MAX_ARNS,
  REFERENCED_LAMBDA_MAX_WAIT_SECONDS,
  collectReferencedLambdaFunctionArns,
} from './lambda-waiter.js';
import {
  localCustomResourceRuntimeActive,
  noteSentToEmulatorRuntime,
} from '../../../local/custom-resource-runtime-gate.js';
import { refusedDelivery, reportUnansweredCreate } from './failed-create-id.js';
import { responseWait } from './response-wait.js';
import { ResponseUrlRenewal } from './response-url-renewal.js';
import { noteLambdaInvoked } from '../../lambda-late-log-delivery.js';
import { noteAcceptedCall, noteUnansweredCall } from '../../../utils/accepted-writes.js';
import {
  deadlineAbortOption,
  deadlineWaiterConfig,
  rethrowIfDeadlineStopped,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';

/**
 * Call onDelivered only after Invoke/Publish returns: a front-door rejection never ran the handler
 * and stays retryable.
 */
export async function sendRequest(
  this: CustomResourceProvider,
  serviceToken: string,
  request: Record<string, unknown>,
  responseKey: string,
  logicalId: string,
  operation: string,
  onDelivered: () => void,
  mask: MaskerFn | undefined,
  urlExpiresAt?: number
): Promise<{ response: CfnCustomResourceResponse; logResult?: string }> {
  const deliver = async <T>(send: () => Promise<T>): Promise<T> => {
    const undo =
      operation === 'Create' && typeof request['ResourceType'] === 'string'
        ? reportUnansweredCreate(logicalId, request['ResourceType'])
        : undefined;
    try {
      return await send();
    } catch (error) {
      if (refusedDelivery(error)) undo?.();
      throw error;
    }
  };

  const renewal =
    urlExpiresAt === undefined || typeof request['RequestId'] !== 'string'
      ? undefined
      : new ResponseUrlRenewal(this, logicalId, {
          serviceToken,
          requestId: request['RequestId'],
          responseKey,
          expiresAt: urlExpiresAt,
        });
  const resourceType =
    typeof request['ResourceType'] === 'string' ? request['ResourceType'] : undefined;

  if (this.isSnsServiceToken(serviceToken)) {
    this.logger.debug(`ServiceToken is SNS topic, publishing to: ${serviceToken}`);
    if (operation === 'Create' || operation === 'Update') {
      await waitForTopicFunctionsReady.call(this, serviceToken, logicalId, mask);
    }
    await deliver(() => this.publishToSns(serviceToken, request));
    onDelivered();
    // The publish says nothing about the handler, which answers when it is done.
    const wait = responseWait(
      resourceType,
      request['ResourceProperties'],
      this.asyncResponseTimeoutMs
    );
    return {
      response: await this.pollS3Response(
        responseKey,
        logicalId,
        operation,
        wait.timeoutMs,
        true,
        false,
        wait.cutShort,
        mask,
        ...(renewal === undefined ? [] : [renewal])
      ),
    };
  }

  await this.waitForBackingLambdaReady(serviceToken, logicalId, mask);

  const invokeResponse = await deliver(() => this.invokeLambda(serviceToken, request));
  onDelivered();
  return {
    response: await this.getCustomResourceResponse(
      invokeResponse,
      responseKey,
      logicalId,
      operation,
      mask,
      resourceType,
      renewal,
      request['ResourceProperties']
    ),
    ...(invokeResponse.LogResult === undefined ? {} : { logResult: invokeResponse.LogResult }),
  };
}

/**
 * Waiter errors can carry the GetFunction response (env vars) and permanent denials: redact and
 * markNonRetryable.
 */
export async function waitForBackingLambdaReady(
  this: CustomResourceProvider,
  serviceToken: string,
  logicalId: string,
  mask: MaskerFn | undefined
): Promise<void> {
  let rejections = new WaiterRejections();
  try {
    await waitUntilFunctionActiveV2(
      deadlineWaiterConfig({
        client: observingLambdaClient(this.lambdaClient, rejections),
        maxWaitTime: 600,
        minDelay: 1,
        maxDelay: 5,
      }),
      { FunctionName: serviceToken }
    );
    rejections = new WaiterRejections();
    await waitUntilFunctionUpdatedV2(
      deadlineWaiterConfig({
        client: observingLambdaClient(this.lambdaClient, rejections),
        maxWaitTime: 600,
        minDelay: 1,
        maxDelay: 5,
      }),
      { FunctionName: serviceToken }
    );
  } catch (error) {
    rethrowIfDeadlineStopped(error);
    this.debugWaiterRejections(logicalId, rejections);
    throw markNonRetryable(
      new Error(
        `Lambda backing custom resource ${logicalId} (${serviceToken}) did not reach a ready state for Invoke: ${describeWaiterFailure(
          error,
          rejections,
          (line) => this.logger.debug(maskerOrIdentity(mask)(line))
        )}`,
        { cause: error }
      )
    );
  }
}

/**
 * Best effort: only Ctrl-C and the resource deadline throw. Check state first: the waiter retries
 * EVERY exception, burning its budget on unreadable ARNs.
 */
export async function waitForReferencedLambdasActive(
  this: CustomResourceProvider,
  logicalId: string,
  serviceToken: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown> | undefined,
  watch: InterruptWatch,
  mask: MaskerFn | undefined
): Promise<void> {
  const debug = (line: string): void => this.logger.debug(maskerOrIdentity(mask)(line));
  // Cap only after filtering, so an ARN new on update is not hidden behind old ones.
  const already = new Set(
    previousProperties === undefined
      ? []
      : collectReferencedLambdaFunctionArns(previousProperties, serviceToken, Infinity)
  );
  const fresh = collectReferencedLambdaFunctionArns(properties, serviceToken, Infinity).filter(
    (arn) => !already.has(arn)
  );
  if (fresh.length > REFERENCED_LAMBDA_MAX_ARNS) {
    debug(
      safeMsg`${logicalId} references ${fresh.length} Lambda functions; only the first ${REFERENCED_LAMBDA_MAX_ARNS} are waited for`
    );
  }
  const arns = fresh.slice(0, REFERENCED_LAMBDA_MAX_ARNS);
  const deadline = Date.now() + REFERENCED_LAMBDA_MAX_WAIT_SECONDS * 1000;
  const abort = new AbortController();
  const poll = setInterval(() => {
    if (watch.isInterrupted()) abort.abort();
  }, 1000);
  try {
    for (const arn of arns) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      let state: string | undefined;
      try {
        const config = await this.lambdaClient.send(
          new GetFunctionConfigurationCommand({ FunctionName: arn }),
          deadlineAbortOption(abort.signal)
        );
        state = config.State;
      } catch (error) {
        rethrowIfDeadlineStopped(error);
        if (watch.isInterrupted()) throw watch.onInterrupted();
        debug(
          safeMsg`Not waiting for ${arn} referenced by ${logicalId}: ${describeAwsFailure(error).summary}`
        );
        continue;
      }
      if (watch.isInterrupted()) throw watch.onInterrupted();
      if (state !== 'Pending') continue;

      // `waitUntil*` rejects a `maxWaitTime` not above its 1s minimum delay.
      const remainingSeconds = Math.floor((deadline - Date.now()) / 1000);
      if (remainingSeconds <= 1) {
        debug(
          safeMsg`The wait budget for the functions referenced by ${logicalId} is spent; leaving ${arn} to the handler`
        );
        break;
      }
      debug(safeMsg`Waiting for ${arn} referenced by ${logicalId} to become Active`);
      try {
        await waitForLambdaFunctionActive(this.lambdaClient, arn, abort.signal, remainingSeconds);
      } catch (error) {
        rethrowIfDeadlineStopped(error);
        if (watch.isInterrupted()) throw watch.onInterrupted();
        debug(
          safeMsg`Referenced function ${arn} of ${logicalId} did not become Active; leaving it to the handler: ${describeAwsFailure(error).summary}`
        );
      }
    }
  } finally {
    clearInterval(poll);
  }
}

/** SNS drops a message for a function that is still Pending, without a retry. */
async function waitForTopicFunctionsReady(
  this: CustomResourceProvider,
  topicArn: string,
  logicalId: string,
  mask: MaskerFn | undefined
): Promise<void> {
  const read = async <T>(what: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await what();
    } catch (error) {
      rethrowIfDeadlineStopped(error);
      this.logger.debug(
        safeMsg`Custom resource ${logicalId}: could not read whether a function behind its topic is ready: ${describeAwsFailure(error).summary}`
      );
      return undefined;
    }
  };
  const pending: string[] = [];
  let NextToken: string | undefined;
  do {
    const page = await read(() =>
      this.snsClient.send(
        new ListSubscriptionsByTopicCommand({ TopicArn: topicArn, ...(NextToken && { NextToken }) })
      )
    );
    for (const { Protocol, Endpoint } of page?.Subscriptions ?? []) {
      if (Protocol !== 'lambda' || Endpoint === undefined) continue;
      const config = await read(() =>
        this.lambdaClient.send(new GetFunctionConfigurationCommand({ FunctionName: Endpoint }))
      );
      if (config?.State === 'Pending' || config?.LastUpdateStatus === 'InProgress') {
        pending.push(Endpoint);
      }
    }
    NextToken = page?.NextToken;
  } while (NextToken);
  for (const arn of pending) {
    try {
      await this.waitForBackingLambdaReady(arn, logicalId, mask);
    } catch (error) {
      rethrowIfDeadlineStopped(error);
      // Another subscriber may be the handler: this one must not fail the request.
      this.logger.warn(
        safeMsg`${describeAwsFailure(error).detail} SNS may not deliver the request to it.`
      );
    }
  }
  // The reads can outlast the deadline: nothing may be delivered after it.
  throwIfDeadlineExpired();
}

export async function publishToSns(
  this: CustomResourceProvider,
  topicArn: string,
  request: Record<string, unknown>
): Promise<void> {
  noteUnansweredCall('PublishCommand');
  await this.snsClient.send(
    new PublishCommand({
      TopicArn: topicArn,
      Message: JSON.stringify(request),
    })
  );
}

export async function invokeLambda(
  this: CustomResourceProvider,
  serviceToken: string,
  request: Record<string, unknown>
): Promise<InvocationResponse> {
  if (localCustomResourceRuntimeActive()) {
    const { invokeCustomResourceFunctionLocally } =
      await import('../../../local/custom-resource-runtime.js');
    const local = await invokeCustomResourceFunctionLocally(
      { lambda: this.lambdaClient, s3: this.s3Client },
      serviceToken,
      request
    );
    if (local !== undefined) {
      noteAcceptedCall({ commandName: 'InvokeCommand' });
      return local;
    }
    if (typeof request['LogicalResourceId'] === 'string') {
      noteSentToEmulatorRuntime(request['LogicalResourceId']);
    }
  }
  noteUnansweredCall('InvokeCommand');
  try {
    return await this.lambdaClient.send(
      new InvokeCommand({
        FunctionName: serviceToken,
        InvocationType: 'RequestResponse',
        LogType: 'Tail',
        Payload: Buffer.from(JSON.stringify(request)),
      })
    );
  } finally {
    // Also on a throw (the function may have run): late log delivery can re-create a deleted log
    // group.
    noteLambdaInvoked(serviceToken);
  }
}
