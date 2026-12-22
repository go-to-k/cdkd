import { LambdaClient, waitUntilFunctionActiveV2 } from '@aws-sdk/client-lambda';
import { describeAwsFailure, verbosePointerSentence } from '../../../utils/aws-failure-text.js';
import { getLogger } from '../../../utils/logger.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { lambdaStatusParts } from './lambda-payload.js';
import {
  deadlineWaiterConfig,
  rethrowIfDeadlineStopped,
} from '../../../deployment/resource-deadline.js';

export class WaiterRejections {
  private readonly seen = new Map<string, Map<string, { error: Error; count: number }>>();
  private readonly ordered: Array<{ error: Error; count: number }> = [];

  nonErrors = 0;

  record(error: unknown): void {
    if (!(error instanceof Error)) {
      this.nonErrors += 1;
      return;
    }
    let byMessage = this.seen.get(error.name);
    if (byMessage === undefined) {
      byMessage = new Map();
      this.seen.set(error.name, byMessage);
    }
    const entry = byMessage.get(error.message);
    if (entry === undefined) {
      const created = { error, count: 1 };
      byMessage.set(error.message, created);
      this.ordered.push(created);
    } else entry.count += 1;
  }

  entries(): Array<{ error: Error; count: number }> {
    return [...this.ordered];
  }
}

export function observingLambdaClient(
  client: LambdaClient,
  rejections: WaiterRejections
): LambdaClient {
  const send = client.send.bind(client) as (...args: unknown[]) => unknown;
  const observed = Object.create(client) as LambdaClient;
  Object.defineProperty(observed, 'send', {
    value: (...args: unknown[]): unknown => {
      const result = send(...args);
      if (!(result instanceof Promise)) return result;
      return result.catch((error: unknown) => {
        rejections.record(error);
        throw error;
      });
    },
  });
  return observed;
}

export function rejectionStatus(error: Error): number | undefined {
  const status = (error as { $metadata?: { httpStatusCode?: unknown } }).$metadata?.httpStatusCode;
  return typeof status === 'number' ? status : undefined;
}

/** Deserialization errors can quote the response body (env vars): report only status and name. */
export function carriesResponseBody(error: Error): boolean {
  const e = error as { $responseBodyText?: unknown; $response?: unknown; $fault?: unknown };
  return (
    e.$responseBodyText !== undefined ||
    (e.$response !== undefined && e.$fault === undefined) ||
    error.name === 'SyntaxError' ||
    error.message.includes('Deserialization error')
  );
}

export function rejectionLine(error: Error, count: number): string {
  const status = rejectionStatus(error);
  const prefix = `(x${count}) ${status === undefined ? '' : `${status}: `}`;
  if (carriesResponseBody(error)) return safeMsg`${prefix}${error.name} (response body withheld)`;
  return safeMsg`${prefix}${describeAwsFailure(error).summary}`;
}

export function waiterRejectionDebugLines(rejections: WaiterRejections): string[] {
  const lines: string[] = [];
  for (const { error, count } of rejections.entries()) {
    const described = describeAwsFailure(error);
    if (!described.redacted || carriesResponseBody(error)) continue;
    const status = rejectionStatus(error);
    lines.push(
      `(x${count}) ${status === undefined ? '' : `${status}: `}${error.name}: ${described.detail}`
    );
  }
  return lines;
}

/**
 * Allowlist only: waiter errors can carry the whole GetFunction response, including env vars and
 * Code.Location.
 */
export function describeLambdaWaiterFailure(
  error: unknown,
  rejections: WaiterRejections
): { text: string; reasons: string[] } | undefined {
  if (!(error instanceof Error)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(error.message);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || !('state' in parsed)) return undefined;
  const result = parsed as { state?: unknown; reason?: unknown; observedResponses?: unknown };
  const observed =
    typeof result.observedResponses === 'object' &&
    result.observedResponses !== null &&
    !Array.isArray(result.observedResponses)
      ? (result.observedResponses as Record<string, unknown>)
      : {};
  const { parts, reasons } = lambdaStatusParts(result.reason);
  if (parts.length === 0) {
    for (const key of Object.keys(observed).reverse()) {
      let response: unknown;
      try {
        response = JSON.parse(key);
      } catch {
        continue;
      }
      const observedStatus = lambdaStatusParts(response);
      if (observedStatus.parts.length > 0) {
        parts.push(...observedStatus.parts);
        reasons.push(...observedStatus.reasons);
        break;
      }
    }
  }
  const lines: string[] = [];
  let payloads = 0;
  let rejectionKeys = 0;
  for (const [key, count] of Object.entries(observed)) {
    if (key.startsWith('{') || key.startsWith('[')) payloads += 1;
    else if (/^\d{3}: OK$/.test(key)) {
      lines.push(typeof count === 'number' ? `(x${count}) ${key}` : key);
    } else rejectionKeys += 1;
  }
  const recorded = rejections.entries();
  for (const { error: rejection, count } of recorded) {
    lines.push(rejectionLine(rejection, count));
  }
  if (lines.length > 0) parts.push(`observed: ${lines.join('; ')}`);
  if (payloads > 0) parts.push(`${payloads} observed response(s) withheld`);
  const nonErrors = rejections.nonErrors;
  if (nonErrors > 0) parts.push(`${nonErrors} non-Error rejection(s) withheld`);
  if (recorded.length === 0 && nonErrors === 0 && rejectionKeys > 0) {
    parts.push(`${rejectionKeys} observed error message(s) withheld`);
  }
  const state = typeof result.state === 'string' ? result.state : 'failure';
  const reason =
    typeof result.reason === 'string' && result.reason !== '' ? `: ${result.reason}` : '';
  return {
    text:
      `${error.name} (waiter ${state}${reason}; ` +
      `${parts.length > 0 ? parts.join(', ') : 'no function status reported'}). ` +
      (reasons.length > 0 ? verbosePointerSentence() : '') +
      `The waiter's raw payload is withheld because it embeds the whole GetFunction ` +
      `response, environment variables included; run \`aws lambda get-function\` for the detail.`,
    reasons,
  };
}

/**
 * Rewrite in place: the caught error stays the `cause`, and chain-walking renderers would print
 * the payload.
 */
export function withholdWaiterPayload(
  error: unknown,
  rejections: WaiterRejections,
  debug: (line: string) => void
): string | undefined {
  const failure = describeLambdaWaiterFailure(error, rejections);
  if (failure === undefined || !(error instanceof Error)) return undefined;
  for (const reason of failure.reasons) debug(safeMsg`Lambda waiter status reason: ${reason}`);
  const described = failure.text;
  const header = `${error.name}: ${error.message}`;
  const stack = typeof error.stack === 'string' ? error.stack : '';
  try {
    Object.defineProperty(error, 'message', {
      value: described,
      writable: true,
      configurable: true,
      enumerable: false,
    });
    Object.defineProperty(error, 'stack', {
      value: stack.startsWith(header)
        ? `${error.name}: ${described}${stack.slice(header.length)}`
        : `${error.name}: ${described}`,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  } catch {
    // A frozen error cannot be rewritten: the wrapper message still withholds the payload, but its
    // `cause` would not.
  }
  return described;
}

export function describeWaiterFailure(
  error: unknown,
  rejections: WaiterRejections,
  debug: (line: string) => void
): string {
  const withheld = withholdWaiterPayload(error, rejections, debug);
  if (withheld !== undefined) return withheld;
  const name = error instanceof Error ? error.name : 'Error';
  return (
    `${name} (no function status reported). ` +
    `The waiter's raw payload is withheld because it embeds the whole GetFunction ` +
    `response, environment variables included; run \`aws lambda get-function\` for the detail.`
  );
}

export async function waitForLambdaFunctionActive(
  client: LambdaClient,
  functionArn: string,
  abortSignal?: AbortSignal,
  maxWaitSeconds = 600
): Promise<void> {
  const rejections = new WaiterRejections();
  try {
    await waitUntilFunctionActiveV2(
      deadlineWaiterConfig(
        {
          client: observingLambdaClient(client, rejections),
          maxWaitTime: maxWaitSeconds,
          minDelay: 1,
          maxDelay: 5,
        },
        abortSignal
      ),
      { FunctionName: functionArn }
    );
  } catch (error) {
    rethrowIfDeadlineStopped(error);
    const log = getLogger().child('LambdaActiveWait');
    for (const line of waiterRejectionDebugLines(rejections)) {
      log.debug(safeMsg`Active waiter for ${functionArn} observed ${line}`);
    }
    throw markNonRetryable(
      new Error(
        `Lambda function ${functionArn} did not reach the Active state: ${describeWaiterFailure(
          error,
          rejections,
          (line) => log.debug(line)
        )}`,
        { cause: error }
      )
    );
  }
}

export const LAMBDA_FUNCTION_ARN =
  /^arn:aws(?:-[a-z]+)*:lambda:[a-z0-9-]+:\d{12}:function:[\w-]+(?::[\w$-]+)?$/;

export const REFERENCED_LAMBDA_MAX_DEPTH = 8;

export const REFERENCED_LAMBDA_MAX_ARNS = 16;

export const REFERENCED_LAMBDA_MAX_WAIT_SECONDS = 600;

export function collectReferencedLambdaFunctionArns(
  properties: unknown,
  excludeArn: string,
  maxArns: number = REFERENCED_LAMBDA_MAX_ARNS
): string[] {
  const found = new Set<string>();
  const walk = (value: unknown, depth: number): void => {
    if (found.size >= maxArns || depth > REFERENCED_LAMBDA_MAX_DEPTH) return;
    if (typeof value === 'string') {
      if (value !== excludeArn && LAMBDA_FUNCTION_ARN.test(value)) found.add(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    if (value !== null && typeof value === 'object') {
      for (const item of Object.values(value)) walk(item, depth + 1);
    }
  };
  walk(properties, 0);
  return [...found];
}
