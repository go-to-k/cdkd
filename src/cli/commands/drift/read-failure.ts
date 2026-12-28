import { refusedBaselineRemedy } from '../refused-baseline-remedy.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { unreadKeyLabel } from '../../../provisioning/unread-keys.js';
import { displaySafe } from '../../../utils/display-safe.js';
import type { ResourceState } from '../../../types/state.js';
import type { NotComparedCause } from './outcome.js';
import { derivedSecretPathsClause, maskedEchoPathsClause, noEchoPathsClause } from './redaction.js';

export function notComparedReason(
  cause: NotComparedCause,
  record?: ResourceState,
  unreadKeys: readonly string[] = []
): string {
  const refusedRemedy = cause === 'baselineRefused' ? refusedBaselineRemedy(record) : undefined;
  const REASONS: Record<NotComparedCause, string> = {
    refused:
      'cdkd refused to resolve a dynamic reference its state records ' +
      '(spell the reference as a full ARN, which names its region)',
    unresolvedToken:
      'its state records a `{{resolve:...}}` spelling cdkd resolves for nobody ' +
      '(permanent; a re-run cannot clear it)',
    readFailed: 'the read or comparison threw, so NONE of its properties were compared',
    incompleteRead:
      `AWS returned it without ${unreadKeys.length > 0 ? unreadKeys.map((key) => displaySafe(key)).join(', ') : 'a property'}, ` +
      'which its type requires, so the read is incomplete and NONE of its properties were compared ' +
      '(AWS answers this way while it modifies a resource: run again when the modification has ended)',
    readAborted:
      `cdkd never read it: ${DRIFT_READ_FAILURE_BREAKER_THRESHOLD} reads in a row earlier in ` +
      'this stack, the same way it would have been read, failed — expired credentials, a ' +
      'revoked role, a permission all of them need, or a burst of throttling — so cdkd ' +
      'stopped reading that way (fix the cause, or re-run if it was throttling)',
    unreadableRecord:
      'its state record is not readable as a resource — not an object, carrying no ' +
      "resource type, or holding a 'properties' map that is not an object — so there was " +
      'nothing to compare (repair or re-import the record)',
    unreadableMap:
      "the record's whole 'resources' map is not a JSON object, so no resource in it could " +
      'be read or compared (repair or re-import the record)',
    baselineRefused:
      'a `cdkd import` run refused to capture its observed baseline, so the only ' +
      'baseline available is the recorded properties that refusal already found ' +
      'untrustworthy' +
      (refusedRemedy === undefined
        ? ' (deploy a change to this resource to restore one)'
        : `. ${refusedRemedy}`),
    noEchoParameter:
      `its state holds the value of a NoEcho parameter, or of a custom resource's attribute declared NoEcho, only as the redaction mask${noEchoPathsClause(record)}, ` +
      'so that value, and any text around it, was not compared — every other property was (permanent by design)',
    maskedEcho:
      `AWS echoes a secret into a property the template does not set${maskedEchoPathsClause(record)}, ` +
      'which its state holds only as the redaction mask, so that value, and any text around it, was not compared — ' +
      'every other property was (permanent by design)',
    derivedSecret:
      `its state holds a secret value, or one built from a secret (an Fn::Split piece, an Fn::Base64 encoding, a join of several, an import from another stack) only as the redaction mask${derivedSecretPathsClause(record)}, ` +
      'so that value, and any text around it, was not compared — every other property was (permanent by design)',
    secretInRecord:
      'its state holds a name or a value the comparison needs only as a secret reference or the ' +
      'redaction mask, so the property the warning names was not compared — every other property ' +
      'was (permanent by design)',
    uncertifiedBaseline:
      'its recorded baseline holds the redaction mask at a position cdkd could not pair ' +
      'with the secret reference there, so that position was not compared — every other ' +
      'property was (deploy a change to this resource to re-capture the baseline)',
    propertyNotRead:
      `${unreadKeys.length > 0 ? unreadKeys.map((key) => displaySafe(unreadKeyLabel(key))).join(', ') : 'a property'} ` +
      'could not be read, now or when its baseline was captured, so that was not compared — ' +
      'every other property was (allow the call the warning names; if the capture missed it, then run ' +
      `${proseQuoted(cdkdRemedy('cdkd state refresh-observed'))} for this stack)`,
    captureMissed:
      'the read right after cdkd created or updated it found it missing or failed, or the ' +
      'deploy failed before recording it, so it has no observed baseline and only the ' +
      'properties its template sets were compared — an out-of-band change to any other ' +
      'property is not seen (run ' +
      `${proseQuoted(cdkdRemedy('cdkd state refresh-observed'))} for this stack, or deploy it ` +
      'again, to capture the baseline)',
  };
  return REASONS[cause];
}

/**
 * Consecutive READ throws per stack and read path; a returned read, no-READ-handler or
 * DriftReadRefusedError resets; non-AWS skips don't count.
 */
export const DRIFT_READ_FAILURE_BREAKER_THRESHOLD = 5;

export type DriftReadPath = 'provider' | 'ccApi';

export const DRIFT_READ_PATH_LABELS: Record<DriftReadPath, string> = {
  provider: "through cdkd's own (SDK) resource providers",
  ccApi: 'through the Cloud Control API',
};

/** Keep in sync with the pair CloudControlProvider.handleError recognizes. */
const NO_READ_HANDLER_NAMES = new Set(['UnsupportedActionException', 'TypeNotFoundException']);

/**
 * Full phrase on purpose: matching only `does not support` would hide genuine, clearable read
 * failures.
 */
const NO_READ_HANDLER_MESSAGE = /does not support READ action/i;

/**
 * Walks the cause chain because a wrap (e.g. ProvisioningError) keeps the original name only on
 * `cause`.
 */
export function isNoReadHandlerError(err: unknown): boolean {
  // A getter or Proxy trap can throw here and escape the per-resource catch; false routes to
  // `readFailed`.
  try {
    let current: unknown = err;
    for (let depth = 0; depth < 10 && current !== null && current !== undefined; depth += 1) {
      const candidate = current as { name?: unknown; message?: unknown; cause?: unknown };
      if (typeof candidate.name === 'string' && NO_READ_HANDLER_NAMES.has(candidate.name)) {
        return true;
      }
      if (
        typeof candidate.message === 'string' &&
        NO_READ_HANDLER_MESSAGE.test(candidate.message)
      ) {
        return true;
      }
      current = candidate.cause;
    }
  } catch {
    return false;
  }
  return false;
}
