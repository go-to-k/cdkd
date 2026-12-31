import {
  GetEventSourceMappingCommand,
  ResourceNotFoundException,
  type LambdaClient,
} from '@aws-sdk/client-lambda';
import { describeAwsStatusReason, verboseAwareText } from '../../../utils/aws-failure-text.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  enclosingDeadlineRemainingMs,
  sleepWithinDeadline,
} from '../../../deployment/resource-deadline.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import { failedReadNote, isTransientReadFailure } from '../../status-read-again.js';

const SETTLING_STATES: ReadonlySet<string> = new Set([
  'Creating',
  'Updating',
  'Enabling',
  'Disabling',
]);

export const MAPPING_SETTLE_POLL_MS = 1000;
export const MAPPING_SETTLE_POLLS = 1800;
export const MAPPING_STALE_READ_GRACE_POLLS = 5;

export interface MappingSettleOptions {
  readonly staleReadGracePolls?: number;
  readonly answeredState?: string;
  readonly notFoundGracePolls?: number;
  readonly pollMs?: number;
  readonly maxPolls?: number;
}

/**
 * Settling opposite to `expectedEnabled` only warns. AWS's reason can name the account, so it goes
 * to debug only.
 */
export async function waitForMappingSettled(
  client: LambdaClient,
  logicalId: string,
  uuid: string,
  expectedEnabled: boolean | undefined,
  log: MaskedLogSinks,
  opts: MappingSettleOptions = {}
): Promise<void> {
  const pollMs = opts.pollMs ?? MAPPING_SETTLE_POLL_MS;
  const maxPolls = opts.maxPolls ?? MAPPING_SETTLE_POLLS;
  const gracePolls = opts.staleReadGracePolls ?? MAPPING_STALE_READ_GRACE_POLLS;
  const notFoundGracePolls = opts.notFoundGracePolls ?? 0;
  let seenSettling = opts.answeredState === undefined || !SETTLING_STATES.has(opts.answeredState);
  const expected =
    expectedEnabled === undefined ? undefined : expectedEnabled ? 'Enabled' : 'Disabled';
  const what = `event source mapping ${logicalId} to settle`;
  if (process.env['CDKD_NO_WAIT'] === 'true') {
    log.debug(`Skipping the wait for ${what} (CDKD_NO_WAIT=true)`);
    return;
  }
  const watch = startInterruptWatch(log.mask(what));
  let last: string | undefined;
  let unanswered: unknown;
  try {
    for (let poll = 1; poll <= maxPolls; poll++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      // The engine's deadline does not cancel this call chain, so the loop must check it.
      if (enclosingDeadlineRemainingMs() <= 0) {
        throw markNonRetryable(
          new Error(
            log.mask(
              `The resource timeout expired while waiting for ${what} (last state: ` +
                `${last ?? 'none read'})${failedReadNote(unanswered)}; the change is not confirmed`
            )
          )
        );
      }
      let mapping;
      try {
        mapping = await client.send(new GetEventSourceMappingCommand({ UUID: uuid }));
        unanswered = undefined;
      } catch (error) {
        const notYetVisible =
          error instanceof ResourceNotFoundException && poll <= notFoundGracePolls;
        if (!(notYetVisible || isTransientReadFailure(error))) {
          throw error;
        }
        unanswered = notYetVisible ? undefined : error;
        log.debug(
          `A read while waiting for ${what} failed (${notYetVisible ? 'not yet visible' : 'throttled or server-side'}); reading again`
        );
      }
      const settled = (state: string): boolean => state === 'Enabled' || state === 'Disabled';
      if (mapping === undefined) {
        // still settling, as far as anyone can tell
      } else if (SETTLING_STATES.has((last = mapping.State ?? 'unknown'))) {
        seenSettling = true;
      } else if (settled(last) && !seenSettling && poll <= gracePolls) {
        // possibly the pre-call state
      } else if (settled(last) && (expected === undefined || last === expected)) {
        return;
      } else if (settled(last)) {
        if (poll <= gracePolls) {
          // possibly the pre-call state
        } else {
          const reason = describeAwsStatusReason({ message: mapping.StateTransitionReason }, '');
          if (reason.redacted) {
            log.debug(`Event source mapping ${logicalId} settled ${last}: ${reason.detail}`);
          }
          log.warn(
            `Event source mapping ${logicalId} settled ${last}, but the template asks for ` +
              `${expected}; ` +
              verboseAwareText(
                "re-run with --verbose for Lambda's reason",
                "Lambda's reason is in the debug output above"
              )
          );
          return;
        }
      } else {
        const head =
          `Event source mapping ${logicalId} settled as ${last}` +
          (expected !== undefined ? `, expected ${expected}` : '');
        const reason = describeAwsStatusReason({ message: mapping.StateTransitionReason }, '');
        if (reason.redacted) log.debug(`${head}: ${reason.detail}`);
        throw markNonRetryable(
          new Error(log.mask(reason.redacted ? `${head}. ${reason.summary}` : head))
        );
      }
      if (poll === maxPolls) break;
      await sleepWithinDeadline(Math.max(0, Math.min(pollMs, enclosingDeadlineRemainingMs())));
    }
  } finally {
    watch.dispose();
  }
  throw markNonRetryable(
    new Error(
      log.mask(
        `Timed out waiting for ${what}: still ${last ?? 'none read'} after ` +
          `${(maxPolls * pollMs) / 1000} seconds${failedReadNote(unanswered)}; the change is not confirmed`
      )
    )
  );
}
