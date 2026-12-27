import type { ResourceDeleteResult, UpdateContext } from '../types/resource.js';
import type { DeleteContext } from './region-check.js';

/**
 * The delete of the old resource inside a delete-first `update()`, reported to the engine; `send`
 * passes `onNothingRemoved` into its delete's context. A delete sent in the same AWS call as the
 * create (one atomic batch) must not go through this.
 */
export async function deleteOldFirst<T extends void | ResourceDeleteResult>(
  context: Pick<UpdateContext, 'onOldDelete'> | undefined,
  send: (deleteContext: Pick<DeleteContext, 'onNothingRemoved'>) => Promise<T>
): Promise<T> {
  const report = context?.onOldDelete;
  let removedNothing = false;
  report?.({ step: 'sending' });
  let result: T;
  try {
    result = await send({
      onNothingRemoved: () => {
        removedNothing = true;
      },
    });
  } catch (error) {
    report?.({ step: 'threw', error });
    throw error;
  }
  report?.(
    removedNothing
      ? { step: 'returned', result, removedNothing: true }
      : { step: 'returned', result }
  );
  return result;
}
