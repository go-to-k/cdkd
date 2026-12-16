/**
 * Shared `cloudformation:DescribeType` invocation with throttle-only retry
 * (issue #1236).
 *
 * DescribeType is throttled per-account, and a deploy can issue a burst of
 * them (the #1182 create-only schema prefetch describes every type in the
 * template at deploy start). A lookup issued moments later — the write-only
 * property resolution during a CC-routed UPDATE is the critical case — can
 * then be throttled past the SDK's own short retry, and the caller's graceful
 * fallback turns the transient throttle into a real failure: the minimal
 * update patch drops a load-bearing write-only property and the update
 * hard-fails (`AWS::ECS::Service.VolumeConfigurations`), or a replacement is
 * mis-classified from a missing create-only schema.
 *
 * The fix is to retry ONLY throttle-shaped failures ({@link isThrottlingError})
 * with the standard backoff before surfacing the error. Non-throttle failures
 * (a missing `cloudformation:DescribeType` permission being the important one)
 * are rethrown immediately so the callers' warn-and-fall-back path stays as
 * fast as before — a caller permanently without the permission must not pay a
 * retry sleep on every lookup.
 */

import {
  DescribeTypeCommand,
  type DescribeTypeCommandOutput,
} from '@aws-sdk/client-cloudformation';
import { withRetry } from '../deployment/retry.js';
import { isThrottlingError } from '../deployment/retryable-errors.js';
import { getAwsClients, type AwsClients } from '../utils/aws-clients.js';
import {
  createConcurrencyLimiter,
  type ScheduledTask,
  type TaskUrgency,
} from '../utils/concurrency-limiter.js';
import { getLogger } from '../utils/logger.js';
import { awsEndpointOverrideActive } from '../utils/aws-client-defaults.js';
import { displaySafe, safeMsg } from '../utils/display-safe.js';
import { verboseAwareText } from '../utils/aws-failure-text.js';

/**
 * Test seam: overriding `sleep` lets unit tests drive the backoff schedule
 * without real waits (mirrors macro-expander's `retryDelays`).
 */
export const describeTypeRetryDelays: { sleep?: (ms: number) => Promise<void> } = {};

/**
 * Retries after the first attempt, throttle-shaped failures only. At the
 * default backoff (1s -> 2s -> 4s -> 8s) this adds at most ~15s of sleep —
 * enough to ride out a prefetch-burst throttle window, small next to the
 * failed-update + rollback cycle it prevents.
 */
const MAX_THROTTLE_RETRIES = 4;

/**
 * Most `DescribeType` calls in flight at once, process-wide (issue #3718).
 *
 * The quota behaves as a RATE limit, not a concurrency one: measured in
 * us-east-1, a 30-call burst after idle drew no throttle, but 134 calls drew
 * throttles at 134 in parallel (45-61 across runs), at 20 (95) and even one at
 * a time (73).
 * So no cap makes a 134-type prefetch throttle-free. What the cap buys is
 * ordering: with at most 20 in flight, an awaited lookup (URGENT) is sent
 * ahead of queued prefetches instead of joining the back of an unbounded
 * burst — at the cost of up to one round trip (~0.2 s) for an awaited lookup
 * that arrives while the first 20 background calls hold every slot. Measured
 * on the same 134 types, the 5 lookups a diff awaited 300 ms
 * after the prefetch started took 18 s before and 0.65-0.8 s with the cap, and
 * lookups that exhausted their retries fell from 86-94 to 9-23. The price is a
 * longer tail for the prefetch as a whole (35 s -> 53-63 s), which nothing
 * waits on and which its owner cancels once done. 20 keeps enough calls
 * overlapped to spend the burst quickly.
 */
export const DESCRIBE_TYPE_MAX_IN_FLIGHT = 20;

/**
 * ONE limiter for every DescribeType-backed resolver, since the throttle is
 * per account rather than per caller. A slot is held across the throttle
 * retries too: a throttled call backing off is exactly the moment to send
 * fewer, not more.
 */
const describeTypeLimiter = createConcurrencyLimiter(DESCRIBE_TYPE_MAX_IN_FLIGHT);

/**
 * DescribeType calls running and queued in the shared limiter. Test-only: the
 * unit tests assert a finished command leaves nothing behind.
 *
 * @test-only-export
 */
export function describeTypeQueueDepth(): { active: number; pending: number } {
  return { active: describeTypeLimiter.activeCount, pending: describeTypeLimiter.pendingCount };
}

/**
 * Issue `DescribeType` for a resource type, retrying throttle-shaped failures
 * with exponential backoff. Any other failure (or a throttle persisting past
 * the retry budget) is thrown to the caller unchanged.
 *
 * `client` defaults to the shared `AwsClients.cloudFormation`; callers that
 * carry their own injected client (`cdkd export`'s primary-identifier
 * resolution) pass it so test doubles keep intercepting.
 *
 * The call waits for a slot of the shared limiter
 * ({@link DESCRIBE_TYPE_MAX_IN_FLIGHT}) as an URGENT task, ahead of any queued
 * prefetch.
 */
export function describeTypeWithThrottleRetry(
  resourceType: string,
  client?: AwsClients['cloudFormation']
): Promise<DescribeTypeCommandOutput> {
  return scheduleDescribeType(resourceType, { ...(client && { client }) }).promise;
}

/**
 * {@link describeTypeWithThrottleRetry} with the scheduling handle exposed:
 * `background: true` queues the call behind every urgent one (a speculative
 * prefetch), `promote()` makes it urgent once a caller starts awaiting that
 * type, and `cancel()` withdraws it while it is still background.
 *
 * A BACKGROUND call must never hold the process open: its request carries the
 * task's `AbortSignal`, and its throttle backoff sleeps on an UNREF'd timer
 * that the same signal cuts short, so a cancelled prefetch settles at once and
 * an uncancelled one keeps a finished command alive no longer than one
 * in-flight round trip. An urgent call is sent exactly as before, its backoff
 * on a REF'd timer: the command is waiting on it.
 *
 * Which of the two a call is follows its CURRENT urgency, per attempt and per
 * sleep, never the `background` it was scheduled with: once `promote()` makes
 * a command wait on the call, a backoff already sleeping has its timer ref'd
 * and every later one sleeps ref'd. The same holds while an awaited lookup is
 * QUEUED behind background calls that hold every slot: it cannot start until
 * one of their backoffs ends. Otherwise nothing ref'd would remain while
 * the command awaits the retry, the event loop would drain, and Node would
 * exit 0 mid-command (issue #3939). Dropping the signal from a promoted call's
 * request is for parity with an urgent one only: an urgent task can no longer
 * be cancelled, so its signal never aborts.
 */
export function scheduleDescribeType(
  resourceType: string,
  options: { client?: AwsClients['cloudFormation']; background?: boolean } = {}
): ScheduledTask<DescribeTypeCommandOutput> {
  const { client, background } = options;
  // Resolved HERE, in the caller's context, not inside the task: a queued task
  // is started by whichever task finishes first, inside THAT task's
  // AsyncLocalStorage scope, so a lookup resolved there could go out on
  // another stack's regional client (`runWithStackAwsClients`).
  // A client that cannot be built fails the TASK, never this call: callers
  // rely on getting a promise to settle.
  let cfn: AwsClients['cloudFormation'] | undefined;
  let clientError: unknown;
  // The caller's scope too, for the same reason as the client.
  const emulator = awsEndpointOverrideActive();
  try {
    cfn = client ?? getAwsClients().cloudFormation;
  } catch (error) {
    clientError = error;
  }
  return describeTypeLimiter.schedule(
    (signal, urgency) =>
      withRetry(
        () => {
          if (cfn === undefined) throw clientError;
          const command = new DescribeTypeCommand({ Type: 'RESOURCE', TypeName: resourceType });
          return urgency.urgent ? cfn.send(command) : cfn.send(command, { abortSignal: signal });
        },
        resourceType,
        {
          maxRetries: MAX_THROTTLE_RETRIES,
          isRetryable: (_message, error) => !signal.aborted && isThrottlingError(error),
          logger: getLogger().child('DescribeType'),
          sleep:
            describeTypeRetryDelays.sleep ?? ((ms: number) => backoffSleep(ms, signal, urgency)),
        }
      ).then((response) => {
        // After the retries, so the stub is never retried: it is an answer.
        if (isAwsEmulatorStubSchema(response.Schema, emulator)) {
          throw new AwsEmulatorStubSchemaError(resourceType);
        }
        return response;
      }),
    { background: background === true }
  );
}

/**
 * The throttle backoff sleep. An urgent call sleeps on a plain REF'd timer.
 * A background call sleeps on a timer `signal` cuts short, UNREF'd while
 * nobody waits on it, so a pending retry never keeps a finished command's
 * process alive. The timer is ref'd the moment a command starts waiting on it
 * (`urgency.onAwaited`): the call is promoted, or an awaited lookup is QUEUED
 * behind the calls holding every slot, and so waits for one of their sleeps
 * to end (issue #3939). Once ref'd it stays ref'd for the rest of this step,
 * at most 1 s (`withRetry` sleeps in steps of at most 1 s); the next step
 * reads `awaited` afresh, so a queued waiter that has since started stops
 * holding the process.
 */
function backoffSleep(ms: number, signal: AbortSignal, urgency: TaskUrgency): Promise<void> {
  if (urgency.urgent) return new Promise((resolve) => setTimeout(resolve, ms));
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('DescribeType prefetch cancelled'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      stopFollowingPromotion();
      resolve();
    }, ms);
    timer.unref?.();
    const stopFollowingPromotion = urgency.onAwaited(() => timer.ref?.());
    const onAbort = (): void => {
      clearTimeout(timer);
      stopFollowingPromotion();
      reject(new Error('DescribeType prefetch cancelled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Resource types cdkd never asks `DescribeType` about: all but one have NO
 * CloudFormation registry schema, so the call can only ever fail for them:
 *
 * - `Custom::<Name>` — the two-segment form the `TypeName` parameter
 *   rejects outright at validation time.
 * - `AWS::CloudFormation::CustomResource` — the generic custom-resource
 *   alias; replacement semantics are handler-driven, not schema-driven.
 * - `AWS::CDK::Metadata` — the CDK-injected construct-tree marker. It is a
 *   synth-only sentinel that cdkd never provisions (the deploy pre-flight,
 *   the diff, `synth`, `import` and `export` all filter it), yet the
 *   create-only schema PREFETCH iterated the raw template type set and so
 *   issued a `DescribeType` for it on EVERY deploy (one that then always failed) —
 *   burning one API call and emitting a "Grant cloudformation:DescribeType"
 *   warning that named a pseudo-resource the user cannot act on. The registry
 *   publishes a schema for it since the 2026-12-16 capture; it stays here
 *   because cdkd never provisions it, so its schema is never needed.
 *
 * - `AWS::Route53::RecordSetGroup` — a CloudFormation-native type with no
 *   registry entry; its replacement rules are hand-authored.
 *
 * Callers must short-circuit on this predicate rather than paying the round
 * trip plus the misleading warning. Kept next to
 * {@link describeTypeWithThrottleRetry} so every DescribeType-backed
 * resolver shares ONE list instead of re-deriving its own inline literal.
 */
export function hasNoRegistrySchema(resourceType: string): boolean {
  return (
    resourceType === 'AWS::CDK::Metadata' ||
    resourceType === 'AWS::CloudFormation::CustomResource' ||
    resourceType === 'AWS::Route53::RecordSetGroup' ||
    resourceType.startsWith('Custom::')
  );
}

let emulatorRegistryMissReported = false;

/**
 * A DescribeType failure that is the AWS Emulator's registry not knowing the
 * type (go-to-k/cdkd#6249): `TypeNotFoundException` while `--aws-emulator`
 * points the clients at the emulator, or a stub schema in place of the type's
 * ({@link isAwsEmulatorStubSchema}). Not a permission problem, so the
 * callers' "Grant cloudformation:DescribeType" warning has no remedy to give,
 * and the emulator lacks many types, so that warning came once per type.
 * Against real AWS this is always `false` and the callers warn as before.
 */
export function isAwsEmulatorRegistryMiss(error: unknown): boolean {
  return (
    error instanceof AwsEmulatorStubSchemaError ||
    (awsEndpointOverrideActive() &&
      (error as { name?: unknown } | null | undefined)?.name === 'TypeNotFoundException')
  );
}

/**
 * AWS Emulator answers `DescribeType` for a type its registry knows with a
 * STUB schema (go-to-k/cdkd#8366): `typeName`, a few attribute `properties`,
 * `sourceUrl`, sometimes `primaryIdentifier` — never `createOnlyProperties`,
 * `writeOnlyProperties`, `readOnlyProperties`, `tagging`, `definitions` or
 * `handlers`. Read as a registry schema, each absent key says "none": a
 * create-only change was planned in place, and the committed snapshots a
 * failed lookup answers from were never read. So the call reports the stub as
 * the registry miss it amounts to ({@link isAwsEmulatorRegistryMiss}), and
 * every reader answers as for a type the emulator's registry lacks.
 *
 * A published schema always carries `additionalProperties` (the provider
 * definition meta-schema requires it), so its absence tells a stub from a
 * full schema whose type has no create-only property, where AWS omits the
 * `createOnlyProperties` key too. Against real AWS this is always `false`.
 * An unparsable or missing `Schema` is left to the reader, as before.
 */
export function isAwsEmulatorStubSchema(
  schema: string | undefined,
  emulator: boolean = awsEndpointOverrideActive()
): boolean {
  if (schema === undefined || !emulator) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(schema);
  } catch {
    return false;
  }
  return (
    typeof parsed === 'object' &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    !Object.hasOwn(parsed, 'additionalProperties')
  );
}

/** The failure {@link scheduleDescribeType} reports for an {@link isAwsEmulatorStubSchema} answer. */
export class AwsEmulatorStubSchemaError extends Error {
  constructor(resourceType: string) {
    super(
      `AWS Emulator's CloudFormation registry answered a stub schema for ${displaySafe(resourceType, { asciiOnly: true })}`
    );
    this.name = 'AwsEmulatorStubSchemaError';
    Object.setPrototypeOf(this, AwsEmulatorStubSchemaError.prototype);
  }
}

/**
 * Report an {@link isAwsEmulatorRegistryMiss} failure: the type at debug
 * level, and one info line per run in place of a warning per type.
 */
export function reportAwsEmulatorRegistryMiss(resourceType: string, fallback: string): void {
  const logger = getLogger().child('DescribeType');
  logger.debug(
    safeMsg`--aws-emulator: the emulator's CloudFormation registry has no full schema for ${resourceType}; ${fallback}.`
  );
  if (emulatorRegistryMissReported) return;
  emulatorRegistryMissReported = true;
  const where = verboseAwareText(
    '(--verbose names each type).',
    '(each type is logged at debug level).'
  );
  logger.info(
    safeMsg`--aws-emulator: the emulator's CloudFormation registry lacks the schema of some resource types, so cdkd uses its offline fallbacks for them instead of the live schema ${where}`
  );
}

/** Test seam: forget that the one {@link reportAwsEmulatorRegistryMiss} info line was printed. */
export function resetAwsEmulatorRegistryMissReportForTests(): void {
  emulatorRegistryMissReported = false;
}
