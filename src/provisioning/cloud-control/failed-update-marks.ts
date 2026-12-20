/**
 * go-to-k/cdkd#8642: the keys a Cloud Control update that did not succeed may
 * have left partly applied.
 *
 * A handler can make several service calls for one patch (SNS writes one
 * subscription attribute per call; API Gateway deletes a method and puts it
 * back). When one fails, AWS keeps what the earlier calls changed, and the
 * FAILED event says nothing about it. Every top-level key of a patch Cloud
 * Control ACCEPTED (it answered with a request token, so the handler ran) is
 * therefore marked unsettled (`UpdateContext.markUnsettled`) once its wait
 * ends in anything but success: the record then says AWS may hold either
 * value, the automatic rollback reverts those keys to the record, and the next
 * deploy re-sends them, as CloudFormation rolls a failed update back.
 *
 * Not marked:
 *  - a synchronous refusal of `UpdateResource` (no request token): the
 *    handler never ran, so the record still describes AWS;
 *  - a handler `NotFound` on the UPDATE: the handler found no resource to
 *    change, so it changed nothing. That resource is gone for a reason outside
 *    this update (go-to-k/cdkd#6106 names it so);
 *  - a handler `NotUpdatable` on the UPDATE: the handler refused the patch
 *    while validating it, before any call (go-to-k/cdkd#8750).
 *
 * A successful wait marks nothing, so an ordinary deploy pays no extra call.
 */
import type { UpdateContext } from '../../types/resource.js';
import { CloudControlOperationFailedError } from './shared.js';
import { MAX_CAUSE_CHAIN_DEPTH } from '../../deployment/retryable-errors/marks.js';

/**
 * The top-level keys a Cloud Control patch TOUCHES: `add`, `replace` and
 * `remove` alike. A removal is a write too: the handler that applied it
 * cleared the value the record still holds.
 */
export function patchTouchedTopLevelKeys(
  ops: ReadonlyArray<{ readonly op?: unknown; readonly path?: unknown }>
): string[] {
  const keys = new Set<string>();
  for (const { op, path } of ops) {
    if (op !== 'add' && op !== 'replace' && op !== 'remove') continue;
    if (typeof path !== 'string') continue;
    const key = path.split('/')[1];
    if (key !== undefined && key !== '') keys.add(key.replace(/~1/g, '/').replace(/~0/g, '~'));
  }
  return [...keys];
}

/**
 * go-to-k/cdkd#8750: the handler's `NotUpdatable` answer on an UPDATE. A
 * handler gives it while validating the patch, before any service call (a
 * cluster-mode ElastiCache replication group's `Immutable` kept every member,
 * measured), so it changed nothing: marking the patch's keys would make every
 * later deploy and the rollback re-send a key the handler refuses.
 */
function handlerRefusedUpdate(error: unknown): boolean {
  return (
    error instanceof CloudControlOperationFailedError &&
    error.ccOperation === 'UPDATE' &&
    error.ccErrorCode === 'NotUpdatable'
  );
}

/** Where {@link markTouchedKeysOnFailure} leaves the keys of a refused patch for the remedy. */
const TOUCHED = Symbol('ccTouchedTopLevelKeys');

/**
 * The top-level keys a `NotUpdatable`-refused patch touched, read from
 * `error` or its causes; `undefined` when none carries them. The
 * NotUpdatable remedy names the keys the patch re-sent unchanged (#8739).
 */
export function refusedPatchTouchedKeys(error: unknown): ReadonlySet<string> | undefined {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < MAX_CAUSE_CHAIN_DEPTH && current !== null && typeof current === 'object';
    depth++
  ) {
    const keys = (current as { [TOUCHED]?: ReadonlySet<string> })[TOUCHED];
    if (keys !== undefined) return keys;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Whether `error` is the handler's own word that the resource was not there. */
function handlerFoundNoResource(error: unknown): boolean {
  return (
    error instanceof CloudControlOperationFailedError &&
    error.ccOperation === 'UPDATE' &&
    error.ccErrorCode === 'NotFound'
  );
}

/**
 * Await the wait of an ACCEPTED update request; when it does not succeed,
 * mark every key `ops` touches unsettled (see the module comment) and rethrow.
 */
export async function markTouchedKeysOnFailure<T>(
  wait: Promise<T>,
  ops: ReadonlyArray<{ readonly op?: unknown; readonly path?: unknown }>,
  context: Pick<UpdateContext, 'markUnsettled'> | undefined
): Promise<T> {
  try {
    return await wait;
  } catch (error) {
    if (handlerRefusedUpdate(error)) {
      Object.defineProperty(error, TOUCHED, {
        value: new Set(patchTouchedTopLevelKeys(ops)),
        configurable: true,
      });
    } else if (!handlerFoundNoResource(error)) {
      for (const key of patchTouchedTopLevelKeys(ops)) context?.markUnsettled?.(key);
    }
    throw error;
  }
}
