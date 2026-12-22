import { runSwap, throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';

/**
 * Send an in-place update's `SetSubscriptionAttributes` plan, one call per
 * entry, each checked against the deadline first.
 */
export async function sendAttributePlan(
  plan: Array<[string, string]>,
  sendOne: (entry: [string, string]) => Promise<void>,
  logicalId: string,
  warn: (message: string) => void
): Promise<void> {
  // go-to-k/cdkd#7715: a pending subscription's policy-and-scope change
  // clears the held policy first, and a later call of the plan sets the new
  // one. go-to-k/cdkd#8837: the subscription filters nothing in between, so
  // the clear and the calls up to that set run as one swap.
  const clearAt = plan.findIndex(
    ([name, value], index) =>
      name === 'FilterPolicy' &&
      value === '' &&
      plan.slice(index + 1).some(([later, v]) => later === 'FilterPolicy' && v !== '')
  );
  const setAt =
    clearAt < 0
      ? -1
      : plan.findIndex(
          ([name, v], index) => index > clearAt && name === 'FilterPolicy' && v !== ''
        );
  for (const [index, entry] of plan.entries()) {
    if (index > clearAt && index <= setAt) continue;
    if (index !== clearAt) {
      throwIfDeadlineExpired();
      await sendOne(entry);
      continue;
    }
    await runSwap({
      what: `SNS subscription ${logicalId} FilterPolicy change`,
      first: async (accepted) => {
        await sendOne(entry);
        accepted();
      },
      // No recover: finishing is the way back, on Ctrl-C too.
      second: async () => {
        try {
          for (const later of plan.slice(clearAt + 1, setAt + 1)) await sendOne(later);
        } catch (error) {
          // Conditional wording: true whether a retry later sets the policy,
          // an automatic rollback restores the old one, or nothing runs again.
          warn(
            safeMsg`SNS subscription ${logicalId}: its FilterPolicy was cleared before this call failed; if the update does not complete, it filters nothing until the subscription is updated again (${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')} restores the previous policy, a re-run sets the new one)`
          );
          throw error;
        }
      },
    });
  }
}
