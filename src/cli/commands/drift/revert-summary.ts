/**
 * `cdkd drift --revert`: the run's summary line and the error that ends it.
 * Split out of `./revert.ts`.
 */
import type { ConsoleLogger } from '../../../utils/logger.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { pasteableCommand } from '../../../utils/pasteable-command.js';
import { PartialFailureError } from '../../../utils/error-handler.js';
import { REVERT_RECREATE_REMEDY } from '../../../provisioning/revert-no-replace.js';
import type { RevertTally } from './revert.js';

/** The post-revert verification's counts (go-to-k/cdkd#7025 step 6). */
export interface RevertVerifiedCounts {
  totalNotApplied: number;
  totalWithheld: number;
  totalUnverified: number;
  totalIntroduced: number;
}

/**
 * Print the revert summary and throw the error that ends a run with any
 * resource not reverted (exit 2); return when everything was reverted.
 */
export function finishRevertRun(
  tally: RevertTally,
  { totalNotApplied, totalWithheld, totalUnverified, totalIntroduced }: RevertVerifiedCounts,
  writeAheadFailedStacks: readonly string[],
  logger: ConsoleLogger
): void {
  const { totalFailed, totalUnsupported, totalSucceeded, totalUnresolvable, totalSiblingRefused } =
    tally;
  const unappliedRefused = tally.totalUnappliedRefused ?? 0;
  const deletedRefRefused = tally.totalDeletedRefRefused ?? 0;
  const statusUnread = tally.totalFeatureStatusUnread ?? 0;
  const refused =
    totalUnresolvable + totalSiblingRefused + unappliedRefused + deletedRefRefused + statusUnread;
  const resourceErrors = totalFailed + totalUnsupported + refused;
  const summaryParts = [`${totalSucceeded} reverted`];
  if (totalNotApplied > 0) summaryParts.push(`${totalNotApplied} not applied by AWS`);
  if (totalWithheld > 0) summaryParts.push(`${totalWithheld} withheld by cdkd`);
  if (totalUnverified > 0) summaryParts.push(`${totalUnverified} not verified`);
  if (totalIntroduced > 0)
    summaryParts.push(`${totalIntroduced} differ where nothing drifted before`);
  if (totalUnsupported > 0) summaryParts.push(`${totalUnsupported} update-not-supported`);
  if (totalSiblingRefused > 0) summaryParts.push(`${totalSiblingRefused} possible sibling writer`);
  if (totalUnresolvable > 0) summaryParts.push(`${totalUnresolvable} reference-unresolvable`);
  if (unappliedRefused > 0) summaryParts.push(`${unappliedRefused} unapplied-write refused`);
  if (deletedRefRefused > 0)
    summaryParts.push(`${deletedRefRefused} naming a resource deleted outside cdkd`);
  if (statusUnread > 0) summaryParts.push(`${statusUnread} feature status unreadable`);
  if (totalFailed > 0) summaryParts.push(`${totalFailed} failed`);
  if (writeAheadFailedStacks.length > 0) {
    summaryParts.push(`${writeAheadFailedStacks.length} stack(s) not reverted`);
  }
  logger.info(safeMsg`\nRevert summary: ${summaryParts.join(', ')}.`);

  // Appended to whichever error below ends the run, so one error names every
  // cause; thrown on its own when it is the only one.
  const notAppliedSentence =
    totalNotApplied > 0
      ? `${totalNotApplied} reverted resource(s) were not applied by AWS: the update was accepted, ` +
        `but a re-read still shows the drift on the paths named above. Re-running --revert sends ` +
        `the same update; this is usually a cdkd provider sending a value the service ignores, ` +
        `so please report it.`
      : '';
  // go-to-k/cdkd#8452: a write cdkd itself withheld is no AWS failure to report.
  const withheldSentence =
    totalWithheld > 0
      ? `${totalWithheld} reverted resource(s) still differ where cdkd withheld a write; each line above names why and the next step.`
      : '';
  const notDoneSentence = [notAppliedSentence, withheldSentence].filter((t) => t !== '').join(' ');
  // go-to-k/cdkd#8655: a retry refuses these again while the resource they name is gone.
  const deletedRefSentence =
    deletedRefRefused > 0
      ? `${deletedRefRefused} resource(s) were refused because their revert names a resource this ` +
        `run found deleted outside cdkd; re-running --revert refuses them again until that ` +
        `resource is recovered as its own line above says.`
      : '';

  if (writeAheadFailedStacks.length > 0) {
    throw new PartialFailureError(
      `Nothing was reverted for ${writeAheadFailedStacks.join(', ')}: cdkd could not save state ` +
        `before sending secret values, so no AWS update ran there (the cause is logged above). ` +
        `Re-run ${pasteableCommand('cdkd drift', [{ hole: 'stacks...' }, { literal: '--revert' }]).command} ` +
        `once state writes succeed.` +
        (resourceErrors > 0
          ? ` Other stacks also reported ${resourceErrors} resource error(s) above.`
          : '') +
        (deletedRefSentence ? ` ${deletedRefSentence}` : '') +
        (notDoneSentence ? ` ${notDoneSentence}` : '')
    );
  }

  // go-to-k/cdkd#7360: `--replace` is not the remedy. See REVERT_RECREATE_REMEDY.
  if (totalUnsupported > 0) {
    logger.warn(
      safeMsg`${totalUnsupported} resource(s) cannot be reverted in place, and a deploy does not re-create them: ` +
        `after a drift the template still matches cdkd state, so a deploy (with or without --replace) ` +
        safeMsg`leaves them unchanged. To put the cdkd-state values back into AWS, for each of them, ${REVERT_RECREATE_REMEDY}.`
    );
  }

  if (resourceErrors > 0) {
    throw new PartialFailureError(
      `Revert completed with ${resourceErrors} resource ` +
        `error(s) (${totalFailed} AWS update failure(s), ${totalUnsupported} ` +
        `update-not-supported, ${refused} refused or unresolvable — those never ` +
        `reached provider.update; each per-resource message above names its cause and remedy` +
        (resourceErrors === deletedRefRefused
          ? '). '
          : `, e.g. missing secretsmanager:GetSecretValue / ssm:GetParameter grants for an ` +
            `unresolvable reference). `) +
        // USAGE text in Commander's own spelling, matching the four sites in
        // `state.ts` and `destroy.ts` this PR converts for the same reason: the
        // reader supplies their own stack name, and `[stacks...]` is what
        // `cdkd drift --help` prints. The old `<stack>` disagreed with it.
        //
        // The fence does NOT report this site: a hole inside a prose `'...'`
        // span is inert under its shape A (the operator selects the span WITH
        // its quotes); the command-tail walk blanks quoted runs first.
        //
        // The placeholder is QUOTED: `[stacks...]` is a bracket EXPRESSION
        // (one character of `s t a c k .`), so bash and zsh expand it against
        // a file named `s` and the line silently retargets a write to AWS.
        // `commandHole('stacks...')` prints `'<stacks...>'` (angle brackets, as
        // `state.ts`'s `Usage:` lines do), the one spelling measured inert
        // under a shell; only the bracket kind differs from `--help`.
        // go-to-k/cdkd#8655: no retry is offered when every error is one a
        // retry refuses again.
        (resourceErrors === deletedRefRefused
          ? deletedRefSentence
          : `Re-run ${pasteableCommand('cdkd drift', [{ hole: 'stacks...' }]).command} to see the remaining drift, then ` +
            `${pasteableCommand('cdkd drift', [{ hole: 'stacks...' }, { literal: '--revert' }]).command} to retry.` +
            (deletedRefSentence ? ` ${deletedRefSentence}` : '')) +
        (notDoneSentence ? ` ${notDoneSentence}` : '')
    );
  }

  if (totalNotApplied > 0 || totalWithheld > 0) {
    throw new PartialFailureError(
      `${notDoneSentence} Re-run ${pasteableCommand('cdkd drift', [{ hole: 'stacks...' }]).command} ` +
        `to see what still differs.`
    );
  }
}
