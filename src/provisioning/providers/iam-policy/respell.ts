import { NoSuchEntityException } from '@aws-sdk/client-iam';
import {
  ResourceDeadlineStoppedError,
  runSwap,
  swapDeadlinePassed,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { holdsSecretDerivedEntry } from '../../iam-policy-targets.js';

/**
 * One inline policy put on one principal, whose name changes only in case
 * (go-to-k/cdkd#6874): CloudFormation deletes the old spelling, then puts the
 * new one, so the new spelling is listed. Shared by `AWS::IAM::Policy` and the
 * role, user and group `Policies`.
 *
 * go-to-k/cdkd#8837: the principal holds no such policy between the delete
 * and the put, so the pair runs as one swap. Once a delete went out, the put
 * follows past the deadline, or the old spelling is put back with its
 * recorded document: when the put fails, on Ctrl-C before it, and when the
 * deadline passed by then and the new document grants something else (the
 * operation then stops where it began rather than granting what it failed to
 * finish). Only a recorded document that is what AWS held is put back: a
 * `{{resolve:` reference or a mask kept in state is not, so with such a
 * document nothing is put once the deadline passed.
 */
export async function putRespelledInlinePolicy(opts: {
  /** Names the swap in the interrupt error. */
  what: string;
  /** The old spellings this principal holds; empty for a plain put. */
  oldNames: readonly string[];
  newName: string;
  newDocument: string;
  /** The recorded document of `oldNames[0]`. */
  oldDocument: unknown;
  remove: (policyName: string) => Promise<unknown>;
  put: (policyName: string, document: string) => Promise<unknown>;
  debug: (message: string) => void;
  warn: (message: string) => void;
  /** Masks a name for a log line. */
  v: (value: string) => string;
}): Promise<void> {
  const { oldNames, newName, newDocument, v } = opts;
  const restoreName = oldNames[0];
  if (restoreName === undefined) {
    throwIfDeadlineExpired();
    await opts.put(newName, newDocument);
    return;
  }
  const oldDocument = opts.oldDocument;
  const restoreDocument =
    oldDocument === undefined || oldDocument === null || holdsSecretDerivedEntry(oldDocument)
      ? undefined
      : typeof oldDocument === 'string'
        ? oldDocument
        : JSON.stringify(oldDocument);
  await runSwap({
    what: opts.what,
    first: async (accepted) => {
      for (const policyName of oldNames) {
        try {
          await opts.remove(policyName);
          accepted();
        } catch (error) {
          if (!(error instanceof NoSuchEntityException)) throw error;
        }
        opts.debug(`Deleted inline policy ${v(policyName)} before putting it as ${v(newName)}`);
      }
    },
    second: async () => {
      // An old document cdkd cannot put back (secret-derived or unrecorded)
      // may grant less than the new one: past the deadline the policy stays
      // absent, the narrower end, and the stop is reported (recover warns).
      if (restoreDocument === undefined && swapDeadlinePassed()) {
        throw new ResourceDeadlineStoppedError();
      }
      if (
        restoreDocument !== undefined &&
        restoreDocument !== newDocument &&
        swapDeadlinePassed()
      ) {
        await opts.put(restoreName, restoreDocument);
        opts.warn(
          `The resource timeout passed while inline policy ${v(restoreName)} was respelled as ${v(newName)} with a new document; cdkd put the old spelling and document back`
        );
        return;
      }
      await opts.put(newName, newDocument);
    },
    // One spelling is put back: IAM holds one policy for all of them.
    recover: async () => {
      if (restoreDocument !== undefined) {
        try {
          await opts.put(restoreName, restoreDocument);
          return;
        } catch {
          // warned below
        }
      }
      opts.warn(
        `Could not put inline policy ${v(restoreName)} back after its respelling as ${v(newName)} did not finish; it is absent until the next deploy or ${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))}`
      );
    },
  });
}
