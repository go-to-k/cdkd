import type { LambdaClient } from '@aws-sdk/client-lambda';
import { getLogger } from '../utils/logger.js';
import { startInterruptWatch } from './interrupt-watch.js';
import {
  enclosingDeadlineExpired,
  enclosingDeadlineSignal,
  outsideEnclosingDeadlines,
} from '../deployment/resource-deadline.js';
import { markNonRetryable } from '../deployment/retryable-errors/marks.js';

/**
 * CloudFormation waits for Active, so any type not measured as tolerant waits. Load the Lambda
 * client only when a wait runs.
 */

/**
 * List only types measured to accept a Pending function; Alias is unlisted because its Cloud
 * Control handler is unmeasured.
 */
export const PENDING_TOLERANT_TYPES: ReadonlySet<string> = new Set([
  'AWS::Lambda::Permission',
  'AWS::Lambda::Url',
  'AWS::Lambda::EventInvokeConfig',
  'AWS::Lambda::EventSourceMapping',
  'AWS::Events::Rule',
  'AWS::SNS::Subscription',
  'AWS::ApiGateway::Method',
  'AWS::ApiGatewayV2::Integration',
  'AWS::Cognito::UserPool',
  'AWS::StepFunctions::StateMachine',
  'AWS::CloudWatch::Alarm',
  'AWS::IAM::Policy',
  'AWS::IAM::ManagedPolicy',
  'AWS::IAM::Role',
]);

interface PendingFunction {
  readonly client: LambdaClient;
  /** Log this, not the function name, which may be secret-derived. */
  readonly logicalId: string;
  readonly functionName: string;
  readonly functionArn: string;
  wait?: Promise<void> | undefined;
}

/** Keyed by the unqualified function ARN. */
const pending = new Map<string, PendingFunction>();

const MAX_DEPTH = 16;

export function notePendingLambdaFunction(
  client: LambdaClient,
  logicalId: string,
  functionName: string,
  functionArn: string | undefined
): void {
  if (typeof functionArn !== 'string' || functionArn === '' || functionName === '') return;
  pending.set(functionArn, { client, logicalId, functionName, functionArn });
}

function namesArn(text: string, arn: string): boolean {
  let from = 0;
  for (;;) {
    const at = text.indexOf(arn, from);
    if (at < 0) return false;
    const next = text.charAt(at + arn.length);
    if (next === '' || !/[\w-]/.test(next)) return true;
    from = at + 1;
  }
}

export function pendingLambdaFunctionsReferencedBy(
  resourceType: string,
  properties: unknown
): string[] {
  if (pending.size === 0 || PENDING_TOLERANT_TYPES.has(resourceType)) return [];
  const found = new Set<string>();
  const visit = (value: unknown, depth: number): void => {
    if (found.size === pending.size || depth > MAX_DEPTH) return;
    if (typeof value === 'string') {
      for (const fn of pending.values()) {
        if (value === fn.functionName || namesArn(value, fn.functionArn)) found.add(fn.functionArn);
      }
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
    } else if (typeof value === 'object' && value !== null) {
      for (const item of Object.values(value)) visit(item, depth + 1);
    }
  };
  visit(properties, 0);
  return [...found];
}

export async function awaitPendingLambdaFunctionsReferencedBy(
  logicalId: string,
  resourceType: string,
  properties: unknown
): Promise<void> {
  const arns = pendingLambdaFunctionsReferencedBy(resourceType, properties);
  if (arns.length === 0) return;
  const log = getLogger().child('LambdaPendingWait');
  const watch = startInterruptWatch(`${logicalId} waiting for a Pending Lambda function`);
  try {
    await Promise.all(
      arns.map(async (arn) => {
        const fn = pending.get(arn);
        if (fn === undefined) return;
        log.debug(`${logicalId} (${resourceType}) waits for ${fn.logicalId} to leave Pending`);
        // Shared by every waiter, so it runs outside the starter's deadline; each waiter stops at
        // its own.
        fn.wait ??= outsideEnclosingDeadlines(() => waitForActive(fn));
        await untilOwnDeadline(fn.wait);
      })
    );
  } finally {
    watch.dispose();
  }
  if (watch.isInterrupted()) throw watch.onInterrupted();
  if (enclosingDeadlineExpired()) {
    throw markNonRetryable(
      new Error(
        `${logicalId}: its resource deadline expired while it waited for a Pending Lambda function; the call was not sent`
      )
    );
  }
}

async function untilOwnDeadline(wait: Promise<void>): Promise<void> {
  const signal = enclosingDeadlineSignal();
  if (signal === undefined) return wait;
  if (signal.aborted) return;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      wait,
      new Promise<void>((resolve) => {
        onAbort = resolve;
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function waitForActive(fn: PendingFunction): Promise<void> {
  // Own watch: a waiter that times out disposes of its watch, and Ctrl-C must still end this
  // shared wait.
  const watch = startInterruptWatch(`Lambda function ${fn.logicalId} waiting to leave Pending`);
  const isInterrupted = watch.isInterrupted;
  const abort = new AbortController();
  const poll = setInterval(() => {
    if (isInterrupted()) abort.abort();
  }, 1000);
  try {
    const { waitForLambdaFunctionActive } =
      await import('./providers/custom-resource/lambda-waiter.js');
    await waitForLambdaFunctionActive(fn.client, fn.functionArn, abort.signal);
    pending.delete(fn.functionArn);
  } catch (error) {
    if (isInterrupted()) {
      fn.wait = undefined;
      return;
    }
    pending.delete(fn.functionArn);
    // The waiter's message names the ARN, which may spell a secret: log only the logical id and
    // error class.
    getLogger()
      .child('LambdaPendingWait')
      .warn(
        `Lambda function ${fn.logicalId} did not report Active (${
          error instanceof Error ? error.name : 'Error'
        }); the resources waiting for it proceed, and AWS decides`
      );
  } finally {
    clearInterval(poll);
    watch.dispose();
  }
}

/** @internal Test seam: forget every recorded function. */
export function resetPendingLambdaFunctionsForTest(): void {
  pending.clear();
}
