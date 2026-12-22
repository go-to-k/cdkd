import { GetChangeCommand, type Route53Client } from '@aws-sdk/client-route-53';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { isThrottlingError, isTransientServerError } from '../../../deployment/retryable-errors.js';
import { enclosingDeadlineRemainingMs } from '../../../deployment/resource-deadline.js';
import { describeAwsFailure, verboseAwareText } from '../../../utils/aws-failure-text.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';

export const CHANGE_INSYNC_POLL_MS = 2000;
export const CHANGE_INSYNC_POLLS = 450;

export function changeIdOf(
  output: { readonly ChangeInfo?: { readonly Id?: string | undefined } | undefined } | undefined
): string | undefined {
  return output?.ChangeInfo?.Id;
}

export interface ChangeInsyncOptions {
  readonly pollMs?: number;
  readonly maxPolls?: number;
}

/**
 * Running out of polls or deadline warns and returns: failing would make rollback delete a healthy
 * resource.
 */
export async function waitForRoute53ChangeInsync(
  client: Route53Client,
  changeId: string | undefined,
  what: string,
  log: MaskedLogSinks,
  opts: ChangeInsyncOptions = {}
): Promise<void> {
  if (process.env['CDKD_FULL_WAIT'] !== 'true') return;
  if (!changeId) {
    log.debug(`No Route 53 change id to wait on for ${what}`);
    return;
  }
  const pollMs = opts.pollMs ?? CHANGE_INSYNC_POLL_MS;
  const maxPolls = opts.maxPolls ?? CHANGE_INSYNC_POLLS;
  const id = changeId.replace(/^\/change\//, '');
  const manual = `To wait manually: ${pasteableAwsCommand(log.mask)`aws route53 wait resource-record-sets-changed --id ${id}`.render()}.`;
  const giveUp = (why: string): void =>
    log.warn(
      `The Route 53 change for ${what} ${why}; continuing (propagation finishes in the background). ${manual}`
    );
  const watch = startInterruptWatch(log.mask(`the Route 53 change for ${what} to reach INSYNC`));
  try {
    for (let poll = 1; poll <= maxPolls; poll++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      if (enclosingDeadlineRemainingMs() <= 0) {
        giveUp('did not reach INSYNC before the resource timeout');
        return;
      }
      try {
        const response = await client.send(new GetChangeCommand({ Id: id }));
        if (response.ChangeInfo?.Status === 'INSYNC') return;
      } catch (error) {
        if (!(isThrottlingError(error) || isTransientServerError(error))) {
          log.debug(`GetChange for ${what} failed: ${describeAwsFailure(error).detail}`);
          giveUp(
            `could not be read (${verboseAwareText('re-run with --verbose for the reason', 'the reason is in the debug output above')})`
          );
          return;
        }
        log.debug(
          `A read while waiting for the Route 53 change for ${what} was throttled or failed server-side; reading again`
        );
      }
      if (poll === maxPolls) break;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, Math.min(pollMs, enclosingDeadlineRemainingMs())))
      );
    }
  } finally {
    watch.dispose();
  }
  giveUp(`did not reach INSYNC within ${(maxPolls * pollMs) / 1000} seconds`);
}
