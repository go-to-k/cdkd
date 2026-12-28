import { throwIfDeadlineExpired } from '../deployment/resource-deadline.js';
import { displayIdent } from '../utils/display-safe.js';
import type { JsonPatchOp } from './json-patch-generator.js';
import { isPlainObject, parsePointer } from './cc-patch-model.js';
import { isSettledContentRefusal, refusalText } from './cc-up-front-removal-fallback.js';

const EMPTY_REQUEST = /\bempty request\b/i;

type Model = Readonly<Record<string, unknown>>;

/**
 * Splits off the removals of top-level members AWS already holds empty. A member the read lacks
 * stays: Cloud Control may not return it. An empty map's presence can be a setting, so it counts
 * only when the refusal says the whole request came out empty.
 */
export function withoutMootRemovals(
  patch: readonly JsonPatchOp[],
  live: Model | undefined,
  emptyRequest = false
): { rest: JsonPatchOp[]; moot: JsonPatchOp[] } {
  const isMoot = (op: JsonPatchOp): boolean => {
    const at = parsePointer(op.path);
    if (op.op !== 'remove' || at?.length !== 1 || live === undefined) return false;
    const held = Object.hasOwn(live, at[0]!) ? live[at[0]!] : undefined;
    if (emptyRequest && isPlainObject(held)) return Object.keys(held).length === 0;
    return held === '' || (Array.isArray(held) && held.length === 0);
  };
  return { rest: patch.filter((op) => !isMoot(op)), moot: patch.filter(isMoot) };
}

/**
 * A handler can turn the removal of what AWS does not hold into a request AWS refuses as empty.
 * After a refusal, sends the patch once more without such removals; nothing else left to send
 * means AWS already holds what was asked for.
 */
export async function sendWithoutMootRemovals<T>(
  patch: readonly JsonPatchOp[],
  send: (patch: readonly JsonPatchOp[]) => Promise<T>,
  readLiveModel: () => Promise<Model | undefined>,
  onNothingLeft: () => void,
  debug: (line: string) => void
): Promise<T | undefined> {
  try {
    return await send(patch);
  } catch (error) {
    if (!isSettledContentRefusal(error) || !patch.some((op) => op.op === 'remove')) throw error;
    const live = await readLiveModel().catch(() => undefined);
    const { rest, moot } = withoutMootRemovals(
      patch,
      live,
      EMPTY_REQUEST.test(refusalText(error) ?? '')
    );
    if (moot.length === 0) throw error;
    debug(
      `the update was refused, and AWS already holds nothing at ${moot.map((op) => displayIdent(op.path)).join(', ')}; ${rest.length > 0 ? 're-sending it once without that removal' : 'nothing is left to send'}`
    );
    if (rest.length === 0) {
      onNothingLeft();
      return undefined;
    }
    throwIfDeadlineExpired(error);
    return await send(rest);
  }
}
