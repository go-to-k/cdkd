import type { ResourceDeleteResult, UpdateContext } from '../types/resource.js';

/**
 * The delete of the old resource inside a delete-first `update()`, reported to the engine. A
 * delete sent in the same AWS call as the create (one atomic batch) must not go through this.
 */
export async function deleteOldFirst<T extends void | ResourceDeleteResult>(
  context: Pick<UpdateContext, 'onOldDelete'> | undefined,
  send: () => Promise<T>
): Promise<T> {
  const report = context?.onOldDelete;
  report?.({ step: 'sending' });
  let result: T;
  try {
    result = await send();
  } catch (error) {
    report?.({ step: 'threw', error });
    throw error;
  }
  report?.({ step: 'returned', result });
  return result;
}
