import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import type { FirehoseProvider } from '../firehose-provider.js';
import {
  DescribeDeliveryStreamCommand,
  ResourceInUseException,
  StartDeliveryStreamEncryptionCommand,
  StopDeliveryStreamEncryptionCommand,
  type DeliveryStreamEncryptionConfiguration,
  type DeliveryStreamEncryptionConfigurationInput,
} from '@aws-sdk/client-firehose';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { describeAwsStatusReason } from '../../../utils/aws-failure-text.js';
import {
  enclosingDeadlineExpired,
  enclosingDeadlineRemainingMs,
  sleepWithinDeadline,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import {
  ENCRYPTION_KEY,
  encryptionMatches,
  ENCRYPTION_POLL_INTERVAL_MS,
  ENCRYPTION_POLL_MAX_ATTEMPTS,
  SETTLE_RESENDS,
  terminalEncryptionFailures,
} from './shared.js';
import { sdkWaitPolls } from '../../resource-timeout-registry.js';
import { waitReads } from '../../status-read-again.js';

function isSettled(
  enc: DeliveryStreamEncryptionConfiguration | undefined,
  streamStatus: string | undefined
): boolean {
  return streamStatus !== 'CREATING' && enc?.Status !== 'ENABLING' && enc?.Status !== 'DISABLING';
}

/**
 * Skip Start/Stop when the state already matches: AWS rejects a redundant call, including Stop
 * after ENABLING_FAILED.
 */
export async function applyEncryptionUpdate(
  this: FirehoseProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  desired: { kind: 'absent' } | { kind: 'usable'; keyType: string; keyArn?: string },
  mask: MaskerFn,
  markUnsettled: ((propertyName: string) => void) | undefined
): Promise<void> {
  const settled = await this.waitForEncryption(logicalId, physicalId, resourceType, mask, {
    what: 'settle',
    done: isSettled,
  });
  if (desired.kind === 'absent') {
    if (settled?.Status !== 'ENABLED' && settled?.Status !== 'DISABLING_FAILED') return;
    this.refuseToStartTransition(logicalId, physicalId, resourceType, 'disable');
    // Must stay after the refusal and before the call: a failure from here on leaves the stream
    // unsettled.
    markUnsettled?.(ENCRYPTION_KEY);
    await this.getClient().send(
      new StopDeliveryStreamEncryptionCommand({ DeliveryStreamName: physicalId })
    );
    await this.warnIfUnfinished(logicalId, 'StopDeliveryStreamEncryption', markUnsettled, () =>
      this.waitForEncryption(logicalId, physicalId, resourceType, mask, {
        what: 'disable',
        done: (enc) => enc === undefined || enc.Status === 'DISABLED',
        inProgress: 'DISABLING',
        failed: 'DISABLING_FAILED',
        staleFailure: settled.Status === 'DISABLING_FAILED',
      })
    );
    return;
  }
  if (encryptionMatches(settled, desired)) return;
  this.refuseToStartTransition(logicalId, physicalId, resourceType, 'enable');
  markUnsettled?.(ENCRYPTION_KEY);
  await this.getClient().send(
    new StartDeliveryStreamEncryptionCommand({
      DeliveryStreamName: physicalId,
      DeliveryStreamEncryptionConfigurationInput: {
        KeyType: desired.keyType as DeliveryStreamEncryptionConfigurationInput['KeyType'],
        ...(desired.keyArn !== undefined && { KeyARN: desired.keyArn }),
      },
    })
  );
  await this.warnIfUnfinished(logicalId, 'StartDeliveryStreamEncryption', markUnsettled, () =>
    this.waitForEncryption(logicalId, physicalId, resourceType, mask, {
      what: 'enable',
      done: (enc) => encryptionMatches(enc, desired),
      inProgress: 'ENABLING',
      failed: 'ENABLING_FAILED',
      staleFailure: settled?.Status === 'ENABLING_FAILED',
    })
  );
}

export async function warnIfUnfinished<T>(
  this: FirehoseProvider,
  logicalId: string,
  call: 'StartDeliveryStreamEncryption' | 'StopDeliveryStreamEncryption',
  markUnsettled: ((propertyName: string) => void) | undefined,
  wait: () => Promise<T>
): Promise<T> {
  try {
    return await wait();
  } catch (error) {
    const outcome =
      typeof error === 'object' && error !== null && terminalEncryptionFailures.has(error)
        ? 'AWS reported the change failed, so the stream may no longer match'
        : 'the stream may still finish the change, so it may no longer match';
    this.logger.warn(
      safeMsg`Firehose delivery stream ${logicalId}: ${call} was sent but the encryption change did not finish; ${outcome} the previous setting cdkd keeps recorded. `.concat(
        markUnsettled === undefined
          ? `Run ${proseQuoted(cdkdRemedy('cdkd drift'))} to compare, then ${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))} to apply the recorded setting or ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))} to record the stream's.`
          : `cdkd records ${ENCRYPTION_KEY} as unsettled, so the next 'cdkd deploy' reads the stream and applies the template's setting. To keep the stream as it ends up instead, run ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))} once the stream no longer reads ENABLING or DISABLING (an accept during the transition keeps the key unsettled).`
      )
    );
    throw error;
  }
}

export function refuseToStartTransition(
  this: FirehoseProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  what: 'enable' | 'disable'
): void {
  const watch = startInterruptWatch(`Firehose ${logicalId} encryption ${what}`);
  try {
    if (watch.isInterrupted()) throw watch.onInterrupted();
  } finally {
    watch.dispose();
  }
  // `remainingMs` can reach 0 before the timer that sets `expired` has run.
  if (!enclosingDeadlineExpired() && enclosingDeadlineRemainingMs() > 0) return;
  throw markNonRetryable(
    new ProvisioningError(
      `The resource timeout expired before encryption could be ${what}d on Firehose ` +
        `delivery stream ${logicalId}; no encryption call was sent`,
      resourceType,
      logicalId,
      physicalId
    )
  );
}

/**
 * AWS refuses an update or a delete while the stream is being created or its encryption switches,
 * whoever started that. The stream's own state decides, not the refusal's wording. `send` must
 * re-read what it sends: a switch can move the version id.
 */
export async function sendWhenSettled(
  this: FirehoseProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  mask: MaskerFn,
  send: () => Promise<void>
): Promise<void> {
  let refusal: unknown;
  for (let resends = 0; ; resends++) {
    throwIfDeadlineExpired(refusal);
    try {
      return await send();
    } catch (error) {
      refusal = error;
      if (!(error instanceof ResourceInUseException) || resends >= SETTLE_RESENDS) throw error;
      this.logger.debug(
        safeMsg`Firehose delivery stream ${logicalId} is busy; sending the call again once it settles`
      );
      const watch = startInterruptWatch(`Firehose ${logicalId} encryption settle`);
      try {
        // A read can lag behind the refusal.
        await sleepWithinDeadline(
          Math.max(0, Math.min(ENCRYPTION_POLL_INTERVAL_MS, enclosingDeadlineRemainingMs()))
        );
        await this.waitForEncryption(logicalId, physicalId, resourceType, mask, {
          what: 'settle',
          done: isSettled,
        });
        // The wait returns on a settled read without asking again.
        if (watch.isInterrupted()) throw watch.onInterrupted();
      } finally {
        watch.dispose();
      }
    }
  }
}

/**
 * With `staleFailure`, `failed` counts only after `inProgress` is seen, so an old failure isn't
 * blamed on this call.
 */
export async function waitForEncryption(
  this: FirehoseProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  mask: MaskerFn,
  opts: {
    what: 'settle' | 'enable' | 'disable';
    done: (
      enc: DeliveryStreamEncryptionConfiguration | undefined,
      streamStatus: string | undefined
    ) => boolean;
    inProgress?: 'ENABLING' | 'DISABLING';
    failed?: 'ENABLING_FAILED' | 'DISABLING_FAILED';
    staleFailure?: boolean;
  }
): Promise<DeliveryStreamEncryptionConfiguration | undefined> {
  const { what, done, inProgress, failed } = opts;
  const watch = startInterruptWatch(`Firehose ${logicalId} encryption ${what}`);
  try {
    const reads = waitReads(
      this.logger,
      `Firehose ${logicalId} encryption`,
      'ends-on-interrupt',
      mask
    );
    let last: string | undefined;
    let sawInProgress = false;
    const maxAttempts = sdkWaitPolls(
      'AWS::KinesisFirehose::DeliveryStream',
      ENCRYPTION_POLL_MAX_ATTEMPTS,
      ENCRYPTION_POLL_INTERVAL_MS
    );
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      // The engine deadline does not cancel this update, so check it here or polling continues
      // unobserved.
      if (enclosingDeadlineRemainingMs() <= 0) {
        throw markNonRetryable(
          new ProvisioningError(
            `The resource timeout expired while waiting to ${what} encryption on Firehose ` +
              `delivery stream ${logicalId} (last status: ${last ?? 'none reported'})${reads.note()}`,
            resourceType,
            logicalId,
            physicalId
          )
        );
      }
      const resp = await reads.next(() =>
        this.getClient().send(new DescribeDeliveryStreamCommand({ DeliveryStreamName: physicalId }))
      );
      const enc = resp?.DeliveryStreamDescription?.DeliveryStreamEncryptionConfiguration;
      if (resp) {
        const streamStatus = resp.DeliveryStreamDescription?.DeliveryStreamStatus;
        if (done(enc, streamStatus)) return enc;
        last = enc?.Status ?? streamStatus;
      }
      if (last !== undefined && last === inProgress) sawInProgress = true;
      if (failed !== undefined && last === failed && (sawInProgress || !opts.staleFailure)) {
        const failure = enc?.FailureDescription;
        const reason = describeAwsStatusReason(
          { code: failure?.Type, message: failure?.Details },
          ''
        );
        if (reason.redacted) {
          this.logger.debug(
            mask(`Firehose ${logicalId} encryption FailureDescription: ${reason.detail}`)
          );
        }
        const terminal = markNonRetryable(
          new ProvisioningError(
            `Failed to ${what} encryption on Firehose delivery stream ${logicalId}: AWS reports ` +
              `${failed}` +
              (reason.redacted ? `. ${reason.summary}` : failure?.Type ? ` (${failure.Type})` : ''),
            resourceType,
            logicalId,
            physicalId
          )
        );
        terminalEncryptionFailures.add(terminal);
        throw terminal;
      }
      if (watch.isInterrupted()) throw watch.onInterrupted();
      await sleepWithinDeadline(
        Math.max(0, Math.min(ENCRYPTION_POLL_INTERVAL_MS, enclosingDeadlineRemainingMs()))
      );
    }
    throw markNonRetryable(
      new ProvisioningError(
        `Timed out waiting to ${what} encryption on Firehose delivery stream ${logicalId} ` +
          `(last status: ${last ?? 'none reported'})${reads.note()}`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  } finally {
    watch.dispose();
  }
}
