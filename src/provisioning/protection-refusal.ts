import { isAwsAuthoredFailure } from '../utils/aws-failure-text.js';
import { escapeRegExp } from '../utils/regexp.js';

/**
 * The phrases AWS uses when it refuses a delete because the resource's own
 * protection flag is on (issue #6855): "deletion protection" (RDS, ELBv2,
 * Cognito), "delete protection" (a log group), "protected against deletion"
 * (DynamoDB), `disableApiTermination` (EC2), "termination protected" (EMR).
 * Each needs its separator, so a logical id such as `DeletionProtectionTable`
 * echoed into a message does not match. The bounds are letters, not `\b`, so
 * a reason code such as `DELETION_PROTECTION_ENABLED` still matches.
 */
const PROTECTION_REFUSAL_TEXT =
  /(?<![a-z])(?:delet(?:e|ion)[ _-]protection|termination[ _-]protect(?:ion|ed))(?![a-z])|\bprotected against deletion\b|\bdisableApiTermination\b|\bprevent-all-deletion\b/i;

/** An ARN, which can carry a user-chosen name, is removed before matching. */
const ARN_TEXT = /\barn:\S+/g;

/** How deep the cause chain is walked; a provider wraps the SDK error once or twice. */
const MAX_CAUSE_DEPTH = 8;

/**
 * Whether a link's text was written by AWS: an SDK service error, or a Cloud
 * Control handler's failure, whose message carries the handler's
 * `StatusMessage`. cdkd's own wrappers interpolate template values, so their
 * text is never read here.
 */
function isAwsWrittenLink(link: Error): boolean {
  return isAwsAuthoredFailure(link) || link.name === 'CloudControlOperationFailedError';
}

/**
 * True when AWS refused the delete because the resource's protection flag is on.
 *
 * AWS text can echo the resource's own name (a table name, a load balancer
 * ARN), which the user chose and may spell `deletion-protection-demo`, so the
 * physical id and every ARN are removed before the phrases are matched.
 */
export function isProtectionRefusal(error: unknown, physicalId?: string): boolean {
  let link: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && link instanceof Error; depth++) {
    if (isAwsWrittenLink(link)) {
      let text = link.message.replace(ARN_TEXT, ' ');
      // Only where it stands alone: a short id inside a word would cut the phrase.
      if (physicalId) {
        const own = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(physicalId)}(?![A-Za-z0-9])`, 'g');
        text = text.replace(own, ' ');
      }
      if (PROTECTION_REFUSAL_TEXT.test(text)) return true;
    }
    link = link.cause;
  }
  return false;
}

/**
 * Errors a caller rethrows unchanged from a DELETE, so a generic failure line
 * further up knows the operation it reports was a delete (go-to-k/cdkd#7635):
 * the update fallback's delete-first rethrow. Only that line reads it; a site
 * that already added {@link protectionRefusalNote} to its own text never marks.
 */
const RETHROWN_DELETE_FAILURES = new WeakSet<object>();

/** Mark `error` as a delete failure rethrown unchanged; returns it. */
export function markRethrownDeleteFailure<E>(error: E): E {
  if (typeof error === 'object' && error !== null) RETHROWN_DELETE_FAILURES.add(error);
  return error;
}

/** Was `error` marked by {@link markRethrownDeleteFailure}? */
export function isRethrownDeleteFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && RETHROWN_DELETE_FAILURES.has(error);
}

/**
 * The clause a deploy or rollback appends to a delete failure AWS refused for
 * the resource's deletion protection (issue #7635), or `''` for any other
 * failure. Those paths show only AWS's error code below `--verbose` and say
 * the next run retries the delete, which fails the same way while the flag is
 * on, and `cdkd deploy` has no `--remove-protection` (only `cdkd destroy`
 * does: its own hint is `protectionRefusalHint`). The text is cdkd's own and
 * quotes nothing AWS wrote, so it needs no masking. It starts with a space
 * and has no closing period, so it fits after any failure text. It never
 * renders `physicalId`: `scripts/check-secret-physical-id-log.ts` relies on
 * that to read an id passed here as not rendered.
 */
export function protectionRefusalNote(error: unknown, physicalId?: string): string {
  if (!isProtectionRefusal(error, physicalId)) return '';
  return (
    ' (AWS refused the delete because deletion protection is on for this resource; ' +
    'every retry fails the same way until the protection is turned off in the console ' +
    "or with the service's own API)"
  );
}
