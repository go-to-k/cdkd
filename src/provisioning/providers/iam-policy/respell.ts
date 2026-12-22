import { NoSuchEntityException } from '@aws-sdk/client-iam';
import {
  ResourceDeadlineStoppedError,
  runSwap,
  swapDeadlinePassed,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { holdsSecretDerivedEntry } from '../../iam-policy-targets.js';
import { policyContentKey } from '../../policy-document-content.js';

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
 * finish). A recorded document is put back only when it is what AWS held;
 * for a `{{resolve:` reference, a mask kept in state or no record, the live
 * document is read before the delete and held in memory only (never logged
 * or recorded: it may hold resolved secrets). An absent policy is not the
 * narrower end: it drops the old document's explicit `Deny`. A read that
 * fails refuses the respelling before anything is deleted.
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
  /** The live document of `policyName` as IAM returns it (URL-encoded). */
  read: (policyName: string) => Promise<string | undefined>;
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
  let restoreDocument =
    oldDocument === undefined || oldDocument === null || holdsSecretDerivedEntry(oldDocument)
      ? undefined
      : typeof oldDocument === 'string'
        ? oldDocument
        : JSON.stringify(oldDocument);
  if (restoreDocument === undefined) {
    throwIfDeadlineExpired();
    restoreDocument = await readLiveDocument(opts.read, restoreName, newName, v);
  }
  const differs =
    restoreDocument !== undefined &&
    policyContentKey(restoreDocument) !== policyContentKey(newDocument);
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
      // No document to put back: IAM answered that the old spelling was not
      // held, yet a delete went out (a concurrent put). Past the deadline
      // nothing is put and the stop is reported (recover warns).
      if (restoreDocument === undefined && swapDeadlinePassed()) {
        throw new ResourceDeadlineStoppedError();
      }
      if (restoreDocument !== undefined && differs && swapDeadlinePassed()) {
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

/**
 * The live document of the old spelling, read before its delete because the
 * recorded one cannot be put back. `undefined` when IAM holds no such policy
 * (nothing to put back); any other failure refuses the respelling.
 */
async function readLiveDocument(
  read: (policyName: string) => Promise<string | undefined>,
  policyName: string,
  newName: string,
  v: (value: string) => string
): Promise<string | undefined> {
  const refusal = (cause: string): string =>
    `Could not read inline policy ${v(policyName)} before respelling it as ${v(newName)} (${cause}); cdkd deleted nothing. Its recorded document cannot be put back if the respelling stops, so cdkd reads the live one first: grant the matching iam:Get*Policy permission and re-run the deploy`;
  let raw: string | undefined;
  try {
    raw = await read(policyName);
  } catch (error) {
    if (error instanceof NoSuchEntityException) return undefined;
    throw new Error(refusal(errorName(error)), { cause: error });
  }
  if (raw === undefined || raw === '') throw new Error(refusal('no document returned'));
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function errorName(error: unknown): string {
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === 'string' && name !== '' ? name : 'error';
}
