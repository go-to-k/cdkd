import type { CloudControlProvider } from '../cloud-control-provider.js';
import {
  GetResourceCommand,
  GetResourceRequestStatusCommand,
  type GetResourceRequestStatusCommandOutput,
  type ProgressEvent,
} from '@aws-sdk/client-cloudcontrol';
import { recordPhase } from '../../utils/phase-timings.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { markNonRetryable, markRedactedCause } from '../../deployment/retryable-errors.js';
import { shellQuote } from '../../state/lock-contention-message.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { withPasteableAwsProfile } from '../../utils/pasteable-aws-profile.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import { getTopLevelDeployAttributeNames } from '../read-only-properties.js';
import {
  type InterruptWatch,
  isInterruptedWaitError,
  startInterruptWatch,
} from '../interrupt-watch.js';
import { ccPollCapMs } from '../slow-cc-operation-timeouts.js';
import { raiseTimeoutHint, resolvedResourceWarnAfterMs } from '../resource-timeout-registry.js';
import {
  enclosingDeadlineRemainingMs,
  formatWarnElapsed,
} from '../../deployment/resource-deadline.js';
import type { CreateContext, ResourceCreateResult } from '../../types/resource.js';
import {
  CloudControlOperationFailedError,
  CloudControlWaitAbandonedError,
  type AbandonedRequestOutcome,
  failedOutcome,
  noteNamedEarlier,
  rememberHandlerText,
} from './shared.js';
import { describePollFailure, isTransientPollFailure } from './poll-failure.js';
import { maskCallerIdentity, handlerAuthFailureHint } from './caller-identity.js';
import { failureCodeWithoutMessage } from '../../utils/aws-failure-text.js';
import type { RequestRun } from '../../deployment/cc-pending-requests.js';
import { createdWithinRun } from './created-by-request.js';
import { confirmManagedStackAfterCreate } from './managed-stack-settle.js';
import { regionOrUndefined, sleepUnlessInterrupted } from './handler-settle.js';

/** Poll plus one capped sleep: headroom before the per-resource deadline. */
const CREATE_DEADLINE_HEADROOM_MS = 30_000;

/** Only CREATE journals its request token, so only CREATE abandons ahead of the enclosing deadline. */
function createDeadlineHeadroomMs(operation: 'CREATE' | 'UPDATE' | 'DELETE'): number | undefined {
  if (operation !== 'CREATE') return undefined;
  const remaining = enclosingDeadlineRemainingMs();
  if (!Number.isFinite(remaining)) return undefined;
  return Math.min(CREATE_DEADLINE_HEADROOM_MS, Math.floor(remaining / 4));
}

const STILL_WAITING_INTERVAL_MS = 10 * 60_000;

/** One line per interval, and none before the deadline's own warning (5 min by default). */
function stillWaitingNotice(
  startTime: number,
  logicalId: string,
  operation: 'CREATE' | 'UPDATE' | 'DELETE',
  resourceType: string,
  limitMs: number
): () => string | undefined {
  const warnAfterMs = resolvedResourceWarnAfterMs(resourceType) ?? 0;
  let nextMs = STILL_WAITING_INTERVAL_MS;
  while (nextMs <= warnAfterMs) nextMs += STILL_WAITING_INTERVAL_MS;
  return () => {
    const elapsedMs = Date.now() - startTime;
    if (elapsedMs < nextMs) return undefined;
    while (nextMs <= elapsedMs) nextMs += STILL_WAITING_INTERVAL_MS;
    return (
      safeMsg`Still waiting for the ${operation} of ${logicalId} (${resourceType}) after ` +
      `${formatWarnElapsed(elapsedMs)}; cdkd stops waiting at ${formatWarnElapsed(limitMs)}` +
      raiseTimeoutHint(displaySafe(resourceType))
    );
  };
}

export async function waitForOperation(
  this: CloudControlProvider,
  requestToken: string,
  logicalId: string,
  operation: 'CREATE' | 'UPDATE' | 'DELETE',
  resourceType: string,
  transientGraceMs: number = this.POLL_TRANSIENT_GRACE_MS,
  /**
   * Enable only when the caller journals the token on abandonment; otherwise ending early makes it
   * re-send the create.
   */
  abandonBeforeDeadline = false,
  /** Set only where a journal or the caller keeps the token, so ending the poll loses nothing. */
  watch?: InterruptWatch
): Promise<ProgressEvent> {
  const startTime = Date.now();
  let attempts = 0;
  const schedule = this.pollSchedule();
  let pollInterval = schedule.initialMs;
  let lastSleepMs = 0;
  let lastSeenIdentifier: string | undefined;
  let transientOutageStartedAt: number | undefined;
  let lastTransientError: unknown;

  const maxWaitMs = ccPollCapMs(resourceType, operation, this.MAX_WAIT_TIME_MS);
  const deadlineHeadroomMs = abandonBeforeDeadline
    ? createDeadlineHeadroomMs(operation)
    : undefined;
  const stillWaiting = stillWaitingNotice(
    startTime,
    logicalId,
    operation,
    resourceType,
    Math.min(maxWaitMs, enclosingDeadlineRemainingMs() - (deadlineHeadroomMs ?? 0))
  );
  const pause = async (ms: number): Promise<void> => {
    if (watch !== undefined) {
      const sleep = (slice: number): Promise<void> => this.sleep(slice);
      if (!(await sleepUnlessInterrupted(sleep, ms, watch))) throw watch.onInterrupted();
      return;
    }
    await this.sleep(
      deadlineHeadroomMs === undefined
        ? ms
        : Math.max(0, Math.min(ms, enclosingDeadlineRemainingMs() - deadlineHeadroomMs))
    );
  };

  while (Date.now() - startTime < maxWaitMs) {
    if (
      deadlineHeadroomMs !== undefined &&
      attempts > 0 &&
      enclosingDeadlineRemainingMs() <= deadlineHeadroomMs
    ) {
      throw await this.abandonWait(
        requestToken,
        logicalId,
        operation,
        resourceType,
        lastSeenIdentifier,
        `the per-resource deadline for ${logicalId} (--resource-timeout) was about to run out after ` +
          `${Math.round((Date.now() - startTime) / 1000)}s`,
        lastTransientError
      );
    }
    attempts++;
    const notice = stillWaiting();
    if (notice !== undefined) this.logger.info(notice);

    let statusResponse: GetResourceRequestStatusCommandOutput;
    try {
      statusResponse = await this.cloudControlClient.send(
        new GetResourceRequestStatusCommand({
          RequestToken: requestToken,
        })
      );
    } catch (error) {
      if (!isTransientPollFailure(error)) {
        throw await this.abandonWait(
          requestToken,
          logicalId,
          operation,
          resourceType,
          lastSeenIdentifier,
          'cdkd could not read the operation status and the failure is not retryable',
          error
        );
      }

      transientOutageStartedAt ??= Date.now();
      lastTransientError = error;
      const outageMs = Date.now() - transientOutageStartedAt;
      if (outageMs >= transientGraceMs) {
        throw await this.abandonWait(
          requestToken,
          logicalId,
          operation,
          resourceType,
          lastSeenIdentifier,
          `cdkd could not reach Cloud Control API for ${Math.round(outageMs / 1000)}s`,
          error
        );
      }

      const safePollText = displaySafe(describePollFailure(error).display);
      this.logger.warn(
        `${operation} ${logicalId}: could not read the Cloud Control operation status ` +
          `(attempt ${attempts})${safePollText === '' ? '' : `: ${safePollText}`} — ` +
          `the operation may still be running in AWS; re-polling the same request token in ${pollInterval}ms`
      );
      await pause(pollInterval);
      pollInterval = schedule.next(pollInterval);
      continue;
    }

    // The transient grace measures one unbroken run of failures, so any answered poll resets it.
    transientOutageStartedAt = undefined;
    lastTransientError = undefined;

    const progressEvent = statusResponse.ProgressEvent;

    if (!progressEvent) {
      throw new ProvisioningError(
        `Failed to get status for ${logicalId}: No progress event`,
        'Unknown',
        logicalId
      );
    }

    if (progressEvent.Identifier) {
      lastSeenIdentifier = progressEvent.Identifier;
    }

    this.logger.debug(
      `${operation} ${logicalId}: ${progressEvent.OperationStatus} (attempt ${attempts}, next poll ${pollInterval}ms)`
    );

    switch (progressEvent.OperationStatus) {
      case 'SUCCESS':
        recordPhase(
          'cloud control polls',
          `${operation.toLowerCase()}: last poll gap`,
          attempts > 1 ? lastSleepMs : 0,
          `${logicalId} after ${attempts} poll(s)`
        );
        return progressEvent;

      case 'FAILED': {
        const rawFailureMessage = progressEventFailureText(progressEvent);
        // The message is persisted in events: keep caller ARN and account id masked.
        const failureMessage = maskCallerIdentity(rawFailureMessage);
        if (failureMessage !== rawFailureMessage) {
          this.logger.debug(
            `${operation} ${logicalId}: handler StatusMessage before caller-identity masking: ` +
              displaySafe(rawFailureMessage)
          );
        }
        const failure = new CloudControlOperationFailedError(
          `${operation} failed for ${logicalId}: ${failureMessage}${handlerAuthFailureHint(failureMessage)}`,
          progressEvent.TypeName || 'Unknown',
          logicalId,
          progressEvent.Identifier,
          progressEvent.ErrorCode,
          operation
        );
        if (!progressEvent.Identifier && lastSeenIdentifier) noteNamedEarlier(failure);
        throw rememberHandlerText(failure, rawFailureMessage);
      }

      case 'CANCEL_COMPLETE':
        throw Object.assign(
          new ProvisioningError(
            `${operation} cancelled for ${logicalId}`,
            progressEvent.TypeName || 'Unknown',
            logicalId,
            progressEvent.Identifier
          ),
          // resumeAbandonedRequest reads this flag; do not match the message, which carries the
          // logical id.
          { ccOperationCancelled: true }
        );

      case 'IN_PROGRESS':
      case 'PENDING':
      case 'CANCEL_IN_PROGRESS':
        if (progressEvent.RetryAfter instanceof Date) {
          recordPhase(
            'cloud control polls',
            'RetryAfter hint, ahead of now',
            Math.max(0, progressEvent.RetryAfter.getTime() - Date.now()),
            `next sleep ${pollInterval}ms`
          );
        }
        lastSleepMs = pollInterval;
        await pause(pollInterval);
        pollInterval = schedule.next(pollInterval);
        break;

      default:
        this.logger.warn(
          `Unknown operation status for ${logicalId}: ${progressEvent.OperationStatus}`
        );
        await pause(pollInterval);
        pollInterval = schedule.next(pollInterval);
    }
  }

  throw await this.abandonWait(
    requestToken,
    logicalId,
    operation,
    resourceType,
    lastSeenIdentifier,
    `${operation} timeout for ${logicalId} after ${maxWaitMs / 1000}s${raiseTimeoutHint(displaySafe(resourceType))}`,
    lastTransientError
  );
}

export function progressEventFailureText(
  event: Pick<ProgressEvent, 'StatusMessage' | 'ErrorCode'>
): string {
  const message = event.StatusMessage;
  if (message !== undefined && message.trim() !== '') return message;
  return (
    failureCodeWithoutMessage(event.ErrorCode, 'the Cloud Control handler', 'ErrorCode') ??
    'the Cloud Control handler returned no message and no error code'
  );
}

export async function resumeCreatedResource(
  this: CloudControlProvider,
  logicalId: string,
  resourceType: string,
  identifier: string,
  properties: Record<string, unknown>,
  context?: CreateContext,
  createdWithin?: RequestRun
): Promise<ResourceCreateResult> {
  const mask = maskerOrIdentity(context?.maskSecrets);
  const attributeNamesLookup = getTopLevelDeployAttributeNames(resourceType);
  // Not readCcResourceModel: only NotFound may lead to a create, as other failures leave the
  // resource standing.
  let raw: string | undefined;
  try {
    const response = await this.cloudControlClient.send(
      new GetResourceCommand({ TypeName: resourceType, Identifier: identifier })
    );
    raw = response.ResourceDescription?.Properties;
  } catch (error) {
    if ((error as { name?: string }).name === 'ResourceNotFoundException') {
      throw Object.assign(
        new ProvisioningError(
          `${logicalId}'s resource that an earlier CREATE made no longer exists`,
          resourceType,
          logicalId,
          identifier,
          error instanceof Error ? error : undefined
        ),
        { resumedResourceGone: true }
      );
    }
    throw error;
  }
  const model = typeof raw === 'string' && raw !== '' ? this.parseResourceModel(raw) : {};
  // Judged on the very model that is taken over: a name can change hands between two reads.
  if (
    createdWithin !== undefined &&
    !(await createdWithinRun(resourceType, model, createdWithin))
  ) {
    throw Object.assign(
      new ProvisioningError(
        `${logicalId}'s resource is not proven to be the one an earlier CREATE made`,
        resourceType,
        logicalId,
        identifier
      ),
      { resumedResourceUnproven: true }
    );
  }
  await confirmManagedStackAfterCreate({
    logicalId,
    resourceType,
    physicalId: identifier,
    region: () => regionOrUndefined(this.cloudControlClient),
    warn: (message) => this.logger.warn(mask(message)),
    debug: (message) => this.logger.debug(mask(message)),
    sleep: (ms) => this.sleep(ms),
  });
  const modelKeys = Object.keys(model);
  const enriched = await this.enrichResourceAttributes(resourceType, identifier, model);
  return {
    physicalId: identifier,
    attributes: await this.maskDeployedNonAttributeKeys(
      enriched,
      modelKeys,
      resourceType,
      identifier,
      attributeNamesLookup,
      properties,
      mask
    ),
  };
}

export async function resumeAbandonedRequest(
  this: CloudControlProvider,
  requestToken: string,
  logicalId: string,
  resourceType: string
): Promise<AbandonedRequestOutcome> {
  const watch = startInterruptWatch(`The check of the Cloud Control CREATE of ${logicalId}`);
  try {
    if (watch.isInterrupted()) throw watch.onInterrupted();
    return await readAbandonedRequest.call(this, requestToken, logicalId, resourceType, watch);
  } finally {
    watch.dispose();
  }
}

async function readAbandonedRequest(
  this: CloudControlProvider,
  requestToken: string,
  logicalId: string,
  resourceType: string,
  watch: InterruptWatch
): Promise<AbandonedRequestOutcome> {
  let first: GetResourceRequestStatusCommandOutput;
  try {
    first = await this.cloudControlClient.send(
      new GetResourceRequestStatusCommand({ RequestToken: requestToken })
    );
  } catch (error) {
    if ((error as { name?: string }).name === 'RequestTokenNotFoundException') {
      return { status: 'not-found' };
    }
    return { status: 'unresolved', error };
  }
  let event = first.ProgressEvent;
  if (
    (event?.TypeName !== undefined && event.TypeName !== resourceType) ||
    (event?.Operation !== undefined && event.Operation !== 'CREATE')
  ) {
    return {
      status: 'unresolved',
      error: new Error('the request is not a CREATE of the type the journal records'),
    };
  }
  const ended = ['SUCCESS', 'FAILED', 'CANCEL_COMPLETE'];
  if (event !== undefined && !ended.includes(String(event.OperationStatus))) {
    try {
      event = await this.waitForOperation(
        requestToken,
        logicalId,
        'CREATE',
        resourceType,
        undefined,
        false,
        watch
      );
    } catch (error) {
      if (error instanceof CloudControlOperationFailedError) {
        return failedOutcome(error.ccErrorCode, error.physicalId);
      }
      if ((error as { ccOperationCancelled?: unknown }).ccOperationCancelled === true) {
        const made = (error as ProvisioningError).physicalId;
        return made ? { status: 'cancelled', remnant: made } : { status: 'cancelled' };
      }
      if (isInterruptedWaitError(error)) throw error;
      return { status: 'unresolved', error };
    }
  }
  switch (event?.OperationStatus) {
    case 'SUCCESS':
      return event.Identifier
        ? {
            status: 'succeeded',
            identifier: event.Identifier,
            // Once a request has ended, Cloud Control answers the time it ended.
            ...(event.EventTime instanceof Date && { completedAt: event.EventTime.getTime() }),
          }
        : { status: 'unresolved', error: new Error('the SUCCESS event named no Identifier') };
    case 'FAILED':
      return failedOutcome(event.ErrorCode, event.Identifier);
    case 'CANCEL_COMPLETE':
      return event.Identifier
        ? { status: 'cancelled', remnant: event.Identifier }
        : { status: 'cancelled' };
    default:
      return {
        status: 'unresolved',
        error: new Error(`unexpected operation status ${String(event?.OperationStatus)}`),
      };
  }
}

/** Only CREATE is non-retryable: a replay would create a duplicate resource. */
export async function abandonWait(
  this: CloudControlProvider,
  requestToken: string,
  logicalId: string,
  operation: 'CREATE' | 'UPDATE' | 'DELETE',
  resourceType: string,
  lastSeenIdentifier: string | undefined,
  reason: string,
  cause: unknown
): Promise<CloudControlWaitAbandonedError> {
  // This message is persisted in deployment events: it must not carry unreduced AWS error text.
  const described = describePollFailure(cause);

  const safeDisplay = displaySafe(described.display);
  const causeText = safeDisplay === '' ? '' : `: ${safeDisplay}`;

  if (described.detail !== '') {
    this.logger.debug(
      `${operation} ${logicalId}: the abandoned operation's underlying failure was: ${displaySafe(described.detail)}`
    );
  }

  // asciiOnly: bidi/zero-width chars could visually reorder the pasteable command on this line.
  const identifierClause =
    lastSeenIdentifier === undefined
      ? ''
      : ` The last status cdkd read named the resource ${displaySafe(lastSeenIdentifier, { asciiOnly: true })}.`;

  const consequence =
    operation === 'CREATE'
      ? 'cdkd has NO state record for it: when the failed deploy records the request in the ' +
        "stack's rollback journal, the next cdkd deploy, destroy or rollback checks how it ended, " +
        'and otherwise any resource it creates is untracked'
      : operation === 'DELETE'
        ? 'the resource may or may not have been removed; its state record is kept so a re-run can finish the delete'
        : 'its state record still holds the PREVIOUS properties, so the record may no longer describe the live resource';

  const error = new CloudControlWaitAbandonedError(
    safeMsg`${operation} of ${logicalId} was accepted by Cloud Control API, but cdkd stopped waiting for it ` +
      // Keep the pasteable command last on its line; nothing user-chosen may follow it.
      safeMsg`(${reason}${causeText}). The operation may still be running in AWS, and ${consequence}.` +
      `${identifierClause} Check what it did with:\n  ${await this.buildResumeCommand(requestToken)}`,
    resourceType,
    logicalId,
    requestToken,
    operation,
    lastSeenIdentifier,
    cause instanceof Error ? cause : undefined
  );

  // Marker lets retry classifiers see the withheld cause text; stamp only when the chain actually
  // carries it.
  if (described.marker) markRedactedCause(error);

  return operation === 'CREATE' ? markNonRetryable(error) : error;
}

/**
 * The region is user text: sanitize, then quote each part; omit a changed region, drop the whole
 * command on a changed token.
 */
export async function buildResumeCommand(
  this: CloudControlProvider,
  requestToken: string
): Promise<string> {
  const safeToken = displaySafe(requestToken, { asciiOnly: true });
  if (!safeToken || safeToken !== requestToken) {
    return '(cdkd cannot render a safe resume command for this request token — see the Cloud Control console)';
  }

  let region: string | undefined;
  try {
    region = (await this.cloudControlClient.config.region())?.trim();
  } catch {
    region = undefined;
  }
  const safeRegion =
    region === undefined || region === '' || displaySafe(region, { asciiOnly: true }) !== region
      ? undefined
      : region;
  const regionFlag = safeRegion === undefined ? '' : ` --region ${shellQuote(safeRegion)}`;
  return `${withPasteableAwsProfile('aws cloudcontrol get-resource-request-status')} --request-token ${shellQuote(safeToken)}${regionFlag}`;
}

/** After a create, the identifier names an object cdkd never recorded, so that is not waited out. */
export async function operationOnSameObject(
  provider: CloudControlProvider,
  token: string
): Promise<'UPDATE' | 'DELETE' | undefined> {
  try {
    const { ProgressEvent } = await provider.cloudControlClient.send(
      new GetResourceRequestStatusCommand({ RequestToken: token })
    );
    const running = ProgressEvent?.Operation;
    return running === 'UPDATE' || running === 'DELETE' ? running : undefined;
  } catch {
    return undefined;
  }
}
