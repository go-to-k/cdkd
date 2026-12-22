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
 * go-to-k/cdkd#7376: the Lambda functions this process created and left
 * `Pending`, and the wait a create / update naming one owes before its call.
 *
 * `LambdaFunctionProvider.create` returns while the function is `Pending`
 * (minutes for a VPC-attached one, its hyperplane ENIs being created): waiting
 * on every function would double a benchmark deploy (PR #121). CloudFormation
 * does wait, so a consumer AWS refuses while the function is `Pending` works
 * there and failed here, one consumer at a time: an ELBv2 Lambda target
 * (#5002), a custom resource handing the ARN to AWS (#5261), and
 * `AWS::Lambda::Version` / `AWS::Logs::SubscriptionFilter` (#7376). The class
 * is closed by inverting the default: a create / update whose RESOLVED
 * properties name such a function waits for `Active`, unless its type is in
 * {@link PENDING_TOLERANT_TYPES}, measured to accept a `Pending` function. An
 * unmeasured consumer waits, as CloudFormation's does.
 *
 * Costs nothing without a match: no API call, and the registry holds only
 * functions this process saw `Pending`, each dropped once it is seen `Active`.
 * A LEAF apart from the logger and the interrupt watch; the waiter (and with
 * it `@aws-sdk/client-lambda`) is loaded only when a wait runs.
 */

/**
 * Measured to accept a `Pending` function (us-east-1, 2026-11-30, a VPC
 * function held `Pending` for 3m41s; each call answered while `Pending`):
 * AddPermission, CreateFunctionUrlConfig,
 * PutFunctionEventInvokeConfig, PutTargets, SNS Subscribe, API Gateway
 * PutIntegration (REST and HTTP), CreateUserPool with a trigger. A type that
 * accepts a function that does NOT exist accepts a `Pending` one too:
 * CreateStateMachine, PutMetricAlarm and IAM policy documents (same day).
 * `EventSourceMapping`: `lambda-function/create.ts`'s note at its create
 * return. Measured to REFUSE (not listed): PublishVersion, PutSubscriptionFilter
 * (each succeeded once the function was `Active`), ELBv2 RegisterTargets
 * (#5002), S3 PutBucketNotification (#5261). `AWS::Lambda::Alias` is not
 * listed: CreateAlias accepted, but the type runs through Cloud Control's
 * handler, which was not measured (an alias of a version waits on the version).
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
  /** The function's logical id: what log lines name (its name may be secret-derived). */
  readonly logicalId: string;
  readonly functionName: string;
  readonly functionArn: string;
  /** One wait per function, shared by every consumer reaching it. */
  wait?: Promise<void> | undefined;
}

/** Keyed by the unqualified function ARN. */
const pending = new Map<string, PendingFunction>();

/** Bounds on the property walk: a property bag is user data, not a trusted shape. */
const MAX_DEPTH = 16;

/**
 * Record a function `CreateFunction` returned `Pending`, with the client that
 * created it (its region and credentials: a stack's `--assume-role` scope).
 */
export function notePendingLambdaFunction(
  client: LambdaClient,
  logicalId: string,
  functionName: string,
  functionArn: string | undefined
): void {
  if (typeof functionArn !== 'string' || functionArn === '' || functionName === '') return;
  pending.set(functionArn, { client, logicalId, functionName, functionArn });
}

/** Whether `text` names the ARN as a whole function ARN, qualified or not. */
function namesArn(text: string, arn: string): boolean {
  let from = 0;
  for (;;) {
    const at = text.indexOf(arn, from);
    if (at < 0) return false;
    // `...:function:fn` inside `...:function:fn2` is another function.
    const next = text.charAt(at + arn.length);
    if (next === '' || !/[\w-]/.test(next)) return true;
    from = at + 1;
  }
}

/**
 * The `Pending` functions this process created that `properties` names: a
 * string leaf equal to the function's name, or holding its ARN (bare,
 * qualified, or embedded as in an API Gateway integration URI). None for a
 * type in {@link PENDING_TOLERANT_TYPES}.
 */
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

/**
 * Before a create / update of `logicalId`, wait for every `Pending` function
 * its resolved properties name to turn `Active`. Best effort: a wait that
 * fails (an unreadable or `Failed` function, a spent budget) is warned about
 * and the call goes ahead, so AWS decides. Ctrl-C throws, and so does a
 * resource deadline that expired during the wait: the row has already failed,
 * and the call must not go out after it (`enclosingDeadlineExpired`).
 */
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
        // Shared by every resource waiting for this function, so no one
        // resource's deadline may end it (go-to-k/cdkd#8837): it runs outside
        // the starter's, and each waiter stops at its own instead.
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

/** `wait`, or until the caller's own deadline fires, whichever is first. */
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
  // Its own watch, alive for the shared wait's whole lifetime: a waiter that
  // stops at its own deadline disposes of ITS watch, and a Ctrl-C must still
  // end this wait (go-to-k/cdkd#8837).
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
      // Not dropped: the next consumer waits again.
      fn.wait = undefined;
      return;
    }
    // A function that will not turn Active is not waited for again.
    pending.delete(fn.functionArn);
    // The waiter's message names the ARN, which may spell a secret-derived
    // name: the line names the logical id and the error class only.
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
