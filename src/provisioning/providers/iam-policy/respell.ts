import { NoSuchEntityException } from '@aws-sdk/client-iam';
import {
  runSwap,
  swapDeadlinePassed,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { holdsSecretDerivedEntry } from '../../iam-policy-targets.js';
import { policyContentKey } from '../../policy-document-content.js';

/** What a respelling deletes, and the document it puts back if it stops. */
export interface PreparedRespell {
  /** The old spellings to delete; empty when IAM holds none (a plain put). */
  oldNames: readonly string[];
  /** The document of `oldNames[0]` to put back; set whenever `oldNames` is not empty. */
  restoreDocument?: string;
}

/**
 * Before any delete (go-to-k/cdkd#8837): the document a respelling puts back
 * if it stops. A recorded document is used only when it is what AWS held;
 * for a `{{resolve:` reference, a mask kept in state or no record, the live
 * document is read and held in memory only (never logged or recorded: it may
 * hold resolved secrets). An absent policy is not the narrower end: it drops
 * the old document's explicit `Deny`, so no delete goes out without a
 * document to put back. IAM holding no such policy sends no delete; a read
 * that fails, or a document that does not parse, refuses the respelling.
 */
export async function prepareRespell(opts: {
  /** The old spellings this principal holds; empty for a plain put. */
  oldNames: readonly string[];
  newName: string;
  /** The recorded document of `oldNames[0]`. */
  oldDocument: unknown;
  /** The live document of `policyName` as IAM returns it (URL-encoded). */
  read: (policyName: string) => Promise<string | undefined>;
  /** Masks a name for a message. */
  v: (value: string) => string;
}): Promise<PreparedRespell> {
  const { oldNames, oldDocument } = opts;
  const restoreName = oldNames[0];
  if (restoreName === undefined) return { oldNames: [] };
  if (oldDocument !== undefined && oldDocument !== null && !holdsSecretDerivedEntry(oldDocument)) {
    return {
      oldNames,
      restoreDocument: typeof oldDocument === 'string' ? oldDocument : JSON.stringify(oldDocument),
    };
  }
  throwIfDeadlineExpired();
  const live = await readLiveDocument(opts.read, restoreName, opts.newName, opts.v);
  return live === undefined ? { oldNames: [] } : { oldNames, restoreDocument: live };
}

/**
 * One inline policy put on one principal, whose name changes only in case
 * (go-to-k/cdkd#6874): CloudFormation deletes the old spelling, then puts the
 * new one, so the new spelling is listed. Shared by `AWS::IAM::Policy` and the
 * role, user and group `Policies`.
 *
 * go-to-k/cdkd#8837: the principal holds no such policy between the delete
 * and the put, so the pair runs as one swap. Once a delete went out, the put
 * follows past the deadline, or the old spelling is put back with the
 * document {@link prepareRespell} found: when the put fails, on Ctrl-C before
 * it, and when the deadline passed by then and the new document grants
 * something else (the operation then stops where it began rather than
 * granting what it failed to finish).
 */
export async function putRespelledInlinePolicy(opts: {
  /** Names the swap in the interrupt error. */
  what: string;
  newName: string;
  newDocument: string;
  /** From {@link prepareRespell}, run before this principal (or any) changed. */
  prepared: PreparedRespell;
  remove: (policyName: string) => Promise<unknown>;
  put: (policyName: string, document: string) => Promise<unknown>;
  debug: (message: string) => void;
  warn: (message: string) => void;
  /** Masks a name for a log line. */
  v: (value: string) => string;
}): Promise<void> {
  const { newName, newDocument, v } = opts;
  const { oldNames, restoreDocument } = opts.prepared;
  const restoreName = oldNames[0];
  if (restoreName === undefined || restoreDocument === undefined) {
    throwIfDeadlineExpired();
    await opts.put(newName, newDocument);
    return;
  }
  const differs = policyContentKey(restoreDocument) !== policyContentKey(newDocument);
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
      if (differs && swapDeadlinePassed()) {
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
      try {
        await opts.put(restoreName, restoreDocument);
      } catch {
        opts.warn(
          `Could not put inline policy ${v(restoreName)} back after its respelling as ${v(newName)} did not finish; it is absent until the next deploy or ${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))}`
        );
      }
    },
  });
}

/**
 * The live document of the old spelling, read before its delete because the
 * recorded one cannot be put back. `undefined` when IAM holds no such policy
 * (nothing to delete). Any other failure, and a document that is not a JSON
 * policy, refuses the respelling. The refusal names the error class only and
 * carries no cause: the SDK error may quote the account.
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
    throw new Error(refusal(errorName(error)));
  }
  if (raw === undefined || raw === '') throw new Error(refusal('no document returned'));
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new Error(refusal('the document returned is not URL-encoded'));
  }
  if (!isPolicyDocument(decoded)) {
    throw new Error(refusal('the document returned is not a JSON policy'));
  }
  return decoded;
}

function isPolicyDocument(text: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return false;
  }
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.prototype.hasOwnProperty.call(value, 'Statement')
  );
}

function errorName(error: unknown): string {
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === 'string' && /^[A-Za-z][A-Za-z0-9.]*$/.test(name) ? name : 'error';
}
