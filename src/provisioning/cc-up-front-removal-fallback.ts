import type { JsonPatchOp } from './json-patch-generator.js';
import { isContentRefusalCode } from './cc-named-member-retry.js';

/**
 * AWS's own text of an update REFUSAL: Cloud Control's synchronous
 * `ValidationException`, or the handler's message in the update's `FAILED`
 * event with cdkd's `UPDATE failed for <logicalId>: ` prefix cut, so a logical
 * id never matches. `undefined` for anything else (a timeout, an abandoned or
 * interrupted wait, a missing request token): re-sending while the first
 * operation may still run would bury its error (go-to-k/cdkd#8145 review).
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
 * go-to-k/cdkd#8708 (the #8145 / #8482 class): the undeclared empty members
 * the go-to-k/cdkd#8078 pass removes up front change the request a handler
 * diffs against the read model it was given, and some handlers refuse that
 * change without naming the member: an OpenSearch application's
 * `IamIdentityCenterOptions` ("Invalid update request"), an EC2 instance's
 * blank `Ebs.SnapshotId` (`NotUpdatable`). Without a name, the #8145 loop
 * kept every removal and the deploy failed on every update.
 *
 * So a refusal of the request with up-front removals ({@link refusalText}, a
 * content or `NotUpdatable` code, not an empty-member refusal) that no other
 * retry took (`thrown` is still `error` itself) is re-sent ONCE as the
 * pre-#8078 request (`base`, the patch without them). The patch states end
 * values, so re-sending over a partly applied first attempt converges; a
 * `remove` the first attempt already applied is refused, and that refusal
 * propagates carrying the first one, as any re-send's does. Performance gave
 * way here: a refused update that had up-front removals costs one more send.
 * `CC_UPDATE_REFUSED_PATHS` keeps a measured member out up front, saving the
 * failed first send.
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
    try {
      (retryError as { message: string }).message +=
        `\ncdkd: this was a re-send keeping the empty members the read model holds (go-to-k/cdkd#8708); the first attempt was refused: ${first}`;
    } catch {
      // A frozen error: propagate it as AWS sent it.
    }
    throw retryError;
  }
}
