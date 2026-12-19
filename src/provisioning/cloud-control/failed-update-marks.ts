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
 *    this update (go-to-k/cdkd#6106 names it so).
 *
 * A successful wait marks nothing, so an ordinary deploy pays no extra call.
 */
import type { UpdateContext } from '../../types/resource.js';
import { CloudControlOperationFailedError } from './shared.js';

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
    if (!handlerFoundNoResource(error)) {
      for (const key of patchTouchedTopLevelKeys(ops)) context?.markUnsettled?.(key);
    }
    throw error;
  }
}
