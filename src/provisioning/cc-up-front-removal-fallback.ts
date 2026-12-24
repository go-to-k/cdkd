import type { JsonPatchOp } from './json-patch-generator.js';
import { isContentRefusalCode } from './cc-named-member-retry.js';
import {
  isRetryableTransientError,
  isThrottleRefusal,
  retryClassificationText,
} from '../deployment/retryable-errors.js';
import { isOpaqueHandlerFailure } from '../deployment/retryable-errors/fresh-principal-provenance.js';

const INVALID_MODEL = 'Model validation failed (';

/**
 * Only a definite refusal qualifies: re-sending while the first operation may still run would bury
 * its error.
 */
export function refusalText(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const { name, message, ccOperation } = error as Record<string, unknown>;
  if (typeof message !== 'string') return undefined;
  if (name === 'ValidationException') return message;
  if (name !== 'CloudControlOperationFailedError' || ccOperation !== 'UPDATE') return undefined;
  const cut = /^UPDATE failed for [^:\s]+: /.exec(message);
  return cut === null ? undefined : message.slice(cut[0].length);
}

export function isRefusal(error: unknown): boolean {
  const code = (error as { ccErrorCode?: unknown } | null)?.ccErrorCode;
  return (
    refusalText(error) !== undefined && (isContentRefusalCode(code) || code === 'NotUpdatable')
  );
}

const DENIED = /\b(?:not authori[sz]ed|unauthori[sz]ed|access ?denied(?:exception)?|forbidden)\b/i;

/**
 * AWS refused what the request holds. The caller re-sends a transient refusal itself, and that keeps
 * the AWS-filled members.
 */
export function isSettledContentRefusal(error: unknown): boolean {
  const text = refusalText(error);
  return (
    text !== undefined &&
    isContentRefusalCode((error as { ccErrorCode?: unknown }).ccErrorCode) &&
    !isRetryableTransientError(error, retryClassificationText(error)) &&
    !isThrottleRefusal(error) &&
    !isOpaqueHandlerFailure(error) &&
    !DENIED.test(text)
  );
}

/**
 * The patch states end values, so re-sending over a partly applied attempt converges, except a
 * `remove` already applied: its refusal propagates.
 */
export async function sendWithoutUpFrontRemovals<T>(
  thrown: unknown,
  error: unknown,
  emptyMemberRefusal: boolean,
  upFrontRemovals: readonly JsonPatchOp[],
  base: readonly JsonPatchOp[],
  args: {
    send: (patch: readonly JsonPatchOp[]) => Promise<T>;
    onUpFrontRemovalsDropped?: (paths: readonly string[]) => void;
  }
): Promise<T> {
  if (thrown !== error || emptyMemberRefusal || upFrontRemovals.length === 0) throw thrown;
  if (!isRefusal(error)) throw error;
  args.onUpFrontRemovalsDropped?.(upFrontRemovals.map((op) => op.path));
  try {
    return await args.send(base);
  } catch (retryError) {
    // The sender answers with the first refusal itself when it could not send again.
    if (retryError === error) throw error;
    throw withBothRefusals(error, retryError, upFrontRemovals);
  }
}

/** The error to throw when a re-send that put `removals` back failed too: it names both answers. */
function withBothRefusals(
  error: unknown,
  retryError: unknown,
  removals: readonly JsonPatchOp[]
): unknown {
  const first = refusalText(error);
  const second = refusalText(retryError);
  // A member the re-send put back made the model invalid: lead with the cause.
  const leads =
    second?.startsWith(INVALID_MODEL) === true &&
    removals.some((op) => second.includes(`#${op.path}:`));
  const [thrown, note] = leads
    ? [
        error,
        `a re-send keeping the empty members the read model holds (go-to-k/cdkd#8708) was refused as well: ${second}`,
      ]
    : [
        retryError,
        `this was a re-send keeping the empty members the read model holds (go-to-k/cdkd#8708); the first attempt was refused: ${first}`,
      ];
  try {
    (thrown as { message: string }).message += `\ncdkd: ${note}`;
  } catch {
    // A frozen error: propagate it as AWS sent it.
  }
  return thrown;
}
