import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes } from 'node:crypto';
import { handlerVerdict } from '../provisioning/cloud-control/handler-settle.js';
import { CREATE_CONFLICT_RESEND_DELAYS_MS } from '../provisioning/cloud-control/update-conflict-resend.js';
import { isWordedAsAlreadyDeleted } from '../provisioning/already-deleted-message.js';
import { isCustomResourceType } from '../provisioning/custom-resource-secure-references.js';
import {
  deleteChangedNothing,
  isDeleteAccepted,
  isDeleteStarted,
  isRefusedByName,
  markDeleteStarted,
} from '../provisioning/delete-started.js';
import { deployStopCause } from '../provisioning/deferred-readiness.js';
import { markNotGone } from '../provisioning/not-gone.js';
import { removeProtectionTypes } from '../provisioning/remove-protection-types.js';
import {
  CLEARED_BY_TLS_DOWNGRADE,
  LISTENER_LEFT_IN_PLACE_ON_REMOVAL,
  LISTENER_TLS_DOWNGRADE,
} from '../provisioning/providers/elbv2/shared.js';
import { isFinalSnapshotError } from '../provisioning/final-snapshot.js';
import {
  isInterruptedWaitError,
  startInterruptWatch,
  type InterruptWatch,
} from '../provisioning/interrupt-watch.js';
import { isWaitAbandonedError } from '../provisioning/wait-abandoned.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { getLogger } from '../utils/logger.js';
import { safeMsg } from '../utils/display-safe.js';
import {
  deadlineAllowsRetryAfter,
  deadlineRetrySleep,
  throwIfDeadlineExpired,
} from './resource-deadline.js';
import {
  isMarkedNonRetryable,
  isRetryableDeleteFailure,
  isThrottleRefusal,
  markNonRetryable,
  retryClassificationText,
} from './retryable-errors.js';
import { SLOW_RELEASE_ERROR_MESSAGE_PATTERNS } from './retryable-errors/dependent-release.js';
import { getStackRecords } from './stack-records-scope.js';

/** From the moment the dependent let go: twice the longest release measured. */
export const DEPENDENT_RELEASE_BUDGET_MS = 600_000;
const DELAYS_MS = [5_000, 10_000, 20_000] as const;
const STOP_POLL_MS = 500;
/** For a refusal in no known wording: a service sees a dropped reference within seconds. */
const UNWORDED_DELAYS_MS = [5_000, 8_000, 15_000] as const;
/** CloudFormation sends a delete refused with a conflict again after the same waits as a create. */
export const DELETE_CONFLICT_RESEND_DELAYS_MS = CREATE_CONFLICT_RESEND_DELAYS_MS;
/** A dependent that let go longer ago does not explain a refusal. */
const UNWORDED_WINDOW_MS = 300_000;

export interface HeldResource {
  readonly logicalId: string;
  readonly physicalId: string;
  readonly resourceType: string;
  readonly attributes?: Readonly<Record<string, unknown>> | undefined;
  /** Each refused send turns the guard back on, and the next can read it as still off. */
  readonly removeProtection?: boolean | undefined;
}

const LISTENER_TYPE = 'AWS::ElasticLoadBalancingV2::Listener';
/** What AWS counts as using a trust store or certificate; anything else only mentions its ARN. */
const HOLDER_TYPES: ReadonlySet<string> = new Set([
  LISTENER_TYPE,
  'AWS::ElasticLoadBalancingV2::ListenerCertificate',
  'AWS::ElasticLoadBalancing::LoadBalancer',
  'AWS::ApiGateway::DomainName',
  'AWS::ApiGateway::DomainNameV2',
  'AWS::ApiGatewayV2::DomainName',
  'AWS::AppSync::DomainName',
  'AWS::CloudFront::Distribution',
  'AWS::Cognito::UserPoolDomain',
  'AWS::EC2::ClientVpnEndpoint',
  'AWS::Elasticsearch::Domain',
  'AWS::IoT::DomainConfiguration',
  'AWS::OpenSearchService::Domain',
  'AWS::Transfer::Server',
  'AWS::VpcLattice::Service',
]);

/** Dependents name an IAM server certificate by ARN, its record by name alone. */
function isArnOf(arn: string, physicalId: string): boolean {
  return (
    arn === physicalId || (/:server-certificate\//.test(arn) && arn.endsWith(`/${physicalId}`))
  );
}

/** The ARNs a resource this run deleted or updated named and no longer names, and since when. */
const letGoAt = new Map<string, number>();
/** The same for every type. Digests: a property that reads as an ARN can be a secret. */
const droppedArns = new Map<string, number>();
const digestKey = randomBytes(32);
const digest = (text: string): string =>
  createHmac('sha256', digestKey).update(text).digest('base64');

/** By recorded dependency, per stack: two stacks can use one logical id. */
let droppedIds = new WeakMap<object, Map<string, number>>();

function droppedIdsOfStack(): Map<string, number> | undefined {
  const view = getStackRecords();
  const own = view?.own ?? view;
  const stack = own?.letGoScope ?? own?.runKey;
  if (stack === undefined) return undefined;
  let ids = droppedIds.get(stack);
  if (ids === undefined) droppedIds.set(stack, (ids = new Map()));
  return ids;
}

function arnsIn(value: unknown, into = new Set<string>()): Set<string> {
  if (typeof value === 'string') {
    if (value.startsWith('arn:')) into.add(value);
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, member] of Object.entries(value)) if (key !== 'Tags') arnsIn(member, into);
  }
  return into;
}

type Bag = Record<string, unknown>;

/** What a listener keeps in AWS although its update no longer declares it. */
function leftInPlace(previous: Bag, desired: Bag): unknown[] {
  const plain = LISTENER_TLS_DOWNGRADE.get(String(previous['Protocol']));
  const downgrade = plain !== undefined && plain === desired['Protocol'];
  // An empty list is not sent either.
  const unsent = (value: unknown): boolean =>
    value === undefined || (Array.isArray(value) && value.length === 0);
  return LISTENER_LEFT_IN_PLACE_ON_REMOVAL.filter(
    (key) => unsent(desired[key]) && !(downgrade && CLEARED_BY_TLS_DOWNGRADE.has(key))
  ).map((key) => previous[key]);
}

/** `dependencies` are the logical ids the record named before this delete or update. */
function noteDropped(
  previous: unknown,
  desired: unknown,
  dependencies: readonly string[] | undefined
): void {
  const now = Date.now();
  const still = arnsIn(desired);
  for (const arn of arnsIn(previous)) if (!still.has(arn)) droppedArns.set(digest(arn), now);
  if (dependencies === undefined || dependencies.length === 0) return;
  const ids = droppedIdsOfStack();
  for (const id of dependencies) ids?.set(id, now);
}

/** Call once AWS took the delete. */
export function noteDeleted(
  resourceType: string,
  properties: unknown,
  dependencies?: readonly string[]
): void {
  noteDropped(properties, undefined, dependencies);
  if (HOLDER_TYPES.has(resourceType)) noteLetGo(properties, undefined);
}

/** Call once AWS took the update. */
export function noteUpdated(
  resourceType: string,
  previous: Bag,
  desired: Bag,
  dependencies?: readonly string[]
): void {
  noteDropped(previous, desired, dependencies);
  if (!HOLDER_TYPES.has(resourceType)) return;
  const kept = resourceType === LISTENER_TYPE ? leftInPlace(previous, desired) : [];
  noteLetGo(previous, [desired, kept]);
}

function noteLetGo(previous: unknown, kept: unknown): void {
  const still = arnsIn(kept);
  for (const arn of still) letGoAt.delete(arn);
  for (const arn of arnsIn(previous)) if (!still.has(arn)) letGoAt.set(arn, Date.now());
}

export function resetLetGoForTests(): void {
  letGoAt.clear();
  droppedArns.clear();
  droppedIds = new WeakMap();
}

interface Caller {
  readonly stopped: () => boolean;
  readonly stillOurs?: (() => Promise<boolean>) | undefined;
  readonly resends?: ((error: unknown) => boolean) | undefined;
  readonly waitsOutConflicts: boolean;
}
const callers = new AsyncLocalStorage<Caller>();

/**
 * `stopped` also ends the wait of a delete inside `fn`, e.g. once a sibling has failed.
 * `stillOurs` is asked before each re-send: a name can have been taken again meanwhile.
 * `resends` names the refusals the caller's own loop sends again.
 * `waitsOutConflicts` is false where a later deploy sends the delete again.
 */
export function endingReleaseWaits<T>(
  stopped: () => boolean,
  fn: () => T,
  stillOurs?: () => Promise<boolean>,
  resends?: (error: unknown) => boolean,
  waitsOutConflicts = true
): T {
  return callers.run({ stopped, stillOurs, resends, waitsOutConflicts }, fn);
}

/** When this run made the last dependent it knows of let go; `undefined` while a record holds on. */
function letGoSince(held: HeldResource): number | undefined {
  const ownArns = (arns: Iterable<string>): string[] =>
    [...arns].filter((arn) => isArnOf(arn, held.physicalId));
  const since = Math.max(...ownArns(letGoAt.keys()).map((arn) => letGoAt.get(arn)!));
  if (since === -Infinity) return undefined;
  for (const [logicalId, record] of getStackRecords()?.survivors() ?? []) {
    if (logicalId === held.logicalId || !HOLDER_TYPES.has(record.resourceType)) continue;
    if (ownArns(arnsIn(record.properties)).length > 0) return undefined;
  }
  return since;
}

function isSlowRelease(error: unknown): boolean {
  const text = retryClassificationText(error);
  return (
    isRetryableDeleteFailure(error, text) &&
    SLOW_RELEASE_ERROR_MESSAGE_PATTERNS.some((pattern) => pattern.test(text))
  );
}

/** Refusals no wait ends. A wording missing here only delays the failure. */
const STANDING_REFUSAL =
  /access ?denied|not authorized|unauthorized|protect|not ?empty|must be empty|legal ?hold/i;

/** Codes of a handler AWS answered with a refusal; after any other the delete can still be running. */
const REFUSAL_HANDLER_CODES: ReadonlySet<string> = new Set([
  'InvalidRequest',
  'ResourceConflict',
  'GeneralServiceException',
]);

function isHandlerRefusal(error: unknown): boolean {
  const verdict = handlerVerdict(error, 'DELETE');
  return (
    verdict !== undefined &&
    (verdict.ccErrorCode === undefined || REFUSAL_HANDLER_CODES.has(verdict.ccErrorCode))
  );
}

function isServiceRefusal(error: unknown): boolean {
  let link: unknown = error;
  for (let depth = 0; depth < 10 && typeof link === 'object' && link !== null; depth++) {
    const { $metadata, cause } = link as {
      $metadata?: { httpStatusCode?: unknown };
      cause?: unknown;
    };
    const status = $metadata?.httpStatusCode;
    if (status !== undefined) return status === 400 || status === 409;
    link = cause;
  }
  return false;
}

function withoutNames(text: string, held: HeldResource): string {
  return [held.physicalId, held.resourceType, held.logicalId]
    .filter((name) => name !== '')
    .reduce((left, name) => left.replaceAll(name, ' '), text);
}

/** A refusal no caller's loop sends again, whatever its wording. */
function isUnwordedRefusal(held: HeldResource, error: unknown, conflict: boolean): boolean {
  const { logicalId, physicalId, resourceType } = held;
  return (
    !(held.removeProtection === true && removeProtectionTypes().includes(resourceType)) &&
    !isCustomResourceType(resourceType) &&
    resourceType !== 'AWS::CloudFormation::Stack' &&
    !isInterruptedWaitError(error) &&
    !isFinalSnapshotError(error) &&
    !isMarkedNonRetryable(error) &&
    !isWaitAbandonedError(error) &&
    !isDeleteAccepted(error) &&
    (conflict || !isRetryableDeleteFailure(error)) &&
    callers.getStore()?.resends?.(error) !== true &&
    (isHandlerRefusal(error) || isServiceRefusal(error)) &&
    !isWordedAsAlreadyDeleted(describeAwsFailure(error).detail, [logicalId, physicalId]) &&
    !STANDING_REFUSAL.test(withoutNames(retryClassificationText(error), held))
  );
}

/** AWS is still changing the resource, whoever started that. */
function isDeleteConflict(error: unknown): boolean {
  return (
    callers.getStore()?.waitsOutConflicts !== false &&
    handlerVerdict(error, 'DELETE')?.ccErrorCode === 'ResourceConflict' &&
    !isThrottleRefusal(error)
  );
}

/** When a dependent of this resource last let go of it in this run. */
function droppedSince(held: HeldResource): number | undefined {
  const arns = [held.physicalId, ...Object.values(held.attributes ?? {})].filter(
    (value): value is string => typeof value === 'string' && value.startsWith('arn:')
  );
  const times = [
    ...arns.map((arn) => droppedArns.get(digest(arn))),
    droppedIdsOfStack()?.get(held.logicalId),
  ].filter((time) => time !== undefined);
  return times.length === 0 ? undefined : Math.max(...times);
}

/**
 * Sends a delete again while AWS still counts a dependent this run has removed, or is still
 * changing the resource. Any other refusal is left to the caller's own retry loop.
 */
export async function deleteOnceReleased<T>(
  held: HeldResource,
  send: (resend: boolean) => Promise<T>
): Promise<T> {
  let watch: InterruptWatch | undefined;
  let slowWaits = 0;
  let unworded = 0;
  let conflicts = 0;
  let started = false;
  let unproven = false;
  try {
    for (let waits = 0; ; waits++) {
      try {
        return await send(waits > 0);
      } catch (error) {
        // An earlier send may have stripped the resource: a clean refusal now does not undo that.
        if (started || (unproven && (deleteChangedNothing(error) || isRefusedByName(error))))
          markDeleteStarted(error);
        started ||= isDeleteStarted(error);
        unproven ||= !deleteChangedNothing(error);
        const slow = isSlowRelease(error);
        const conflict = !slow && isDeleteConflict(error);
        if (!slow && !isUnwordedRefusal(held, error, conflict)) throw error;
        const since = conflict ? Date.now() : slow ? letGoSince(held) : droppedSince(held);
        const delayMs = slow
          ? DELAYS_MS[Math.min(slowWaits++, DELAYS_MS.length - 1)]
          : conflict
            ? DELETE_CONFLICT_RESEND_DELAYS_MS[conflicts++]
            : UNWORDED_DELAYS_MS[unworded++];
        if (delayMs === undefined) {
          // No loop around this one may wait for it again.
          throw conflict && error instanceof Error ? markNonRetryable(error) : error;
        }
        const windowMs = slow ? DEPENDENT_RELEASE_BUDGET_MS : UNWORDED_WINDOW_MS;
        const { stopped: ended, stillOurs } = callers.getStore() ?? {};
        const stopped = (): boolean =>
          ended?.() === true || deployStopCause(held.logicalId, held.resourceType) !== undefined;
        if (
          since === undefined ||
          Date.now() + delayMs > since + windowMs ||
          stopped() ||
          !deadlineAllowsRetryAfter(delayMs)
        ) {
          throw error;
        }
        watch ??= startInterruptWatch(safeMsg`Delete of ${held.logicalId}`);
        if (slow && slowWaits === DELAYS_MS.length) {
          getLogger().info(
            safeMsg`  ${held.logicalId} (${held.resourceType}): AWS still counts it as in use by a resource this run removed or changed. A Network Load Balancer takes about 5 minutes to let go; cdkd keeps trying for up to ${DEPENDENT_RELEASE_BUDGET_MS / 60_000} minutes (Ctrl-C stops the wait)`
          );
        }
        if (conflict && conflicts === 1) {
          getLogger().info(
            safeMsg`  ${held.logicalId} (${held.resourceType}): AWS is still changing it and refused the delete (Cloud Control ResourceConflict); cdkd sends it again for about 2 minutes (Ctrl-C stops the wait)`
          );
        }
        if (!slow && !conflict) {
          getLogger().debug(
            safeMsg`  ${held.logicalId} (${held.resourceType}): AWS refused the delete just after this run removed or changed a resource that used it; sending it again in ${delayMs / 1000}s`
          );
        }
        for (let left = delayMs; left > 0; left -= STOP_POLL_MS) {
          if (watch.isInterrupted()) throw watch.onInterrupted();
          if (stopped()) throw error;
          await deadlineRetrySleep(Math.min(left, STOP_POLL_MS), error);
        }
        if (watch.isInterrupted()) throw watch.onInterrupted();
        if (stillOurs !== undefined && !(await stillOurs())) throw markNotGone(error);
        if (stillOurs !== undefined) throwIfDeadlineExpired(error);
        if (stopped()) throw error;
      }
    }
  } finally {
    watch?.dispose();
  }
}
