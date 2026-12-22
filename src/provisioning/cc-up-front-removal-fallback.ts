import type { JsonPatchOp } from './json-patch-generator.js';
import { isContentRefusalCode } from './cc-named-member-retry.js';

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
  const first = refusalText(error);
  const code = (error as { ccErrorCode?: unknown } | null)?.ccErrorCode;
  if (first === undefined) throw error;
  if (!isContentRefusalCode(code) && code !== 'NotUpdatable') throw error;
  args.onUpFrontRemovalsDropped?.(upFrontRemovals.map((op) => op.path));
  try {
    return await args.send(base);
  } catch (retryError) {
    // The sender answers with the first refusal itself when it could not send again.
    if (retryError === error) throw error;
    try {
      (retryError as { message: string }).message +=
        `\ncdkd: this was a re-send keeping the empty members the read model holds (go-to-k/cdkd#8708); the first attempt was refused: ${first}`;
    } catch {
      // A frozen error: propagate it as AWS sent it.
    }
    throw retryError;
  }
}
