import type { OldDeleteProof, ResourceDeleteResult, UpdateContext } from '../types/resource.js';
import type { DeleteContext } from './region-check.js';

/**
 * The delete of the old resource inside a delete-first `update()`, reported to the engine; `send`
 * passes `onNothingRemoved` / `onMayHaveRemoved` into its delete's context. A delete sent in the
 * same AWS call as the create (one atomic batch) must not go through this.
 */
export async function deleteOldFirst<T extends void | ResourceDeleteResult>(
  context: Pick<UpdateContext, 'onOldDelete'> | undefined,
  send: (deleteContext: Pick<DeleteContext, 'onNothingRemoved' | 'onMayHaveRemoved'>) => Promise<T>
): Promise<T> {
  const report = context?.onOldDelete;
  let removedNothing = false;
  let mayHaveRemoved = false;
  const proof = (): OldDeleteProof => ({
    ...(removedNothing && { removedNothing: true as const }),
    ...(mayHaveRemoved && { mayHaveRemoved: true as const }),
  });
  report?.({ step: 'sending' });
  let result: T;
  try {
    result = await send({
      onNothingRemoved: () => {
        removedNothing = true;
      },
      onMayHaveRemoved: () => {
        mayHaveRemoved = true;
      },
    });
  } catch (error) {
    report?.({ step: 'threw', error, ...proof() });
    throw error;
  }
  report?.({ step: 'returned', result, ...proof() });
  return result;
}

/**
 * An AWS SDK client resends a call whose answer it lost, so a not-found answering a resend may
 * follow the first send's delete: only a first attempt's answer proves the delete removed nothing.
 */
export function answeredOnFirstAttempt(answer: unknown): boolean {
  try {
    const attempts = (answer as { $metadata?: { attempts?: unknown } } | null)?.$metadata?.attempts;
    return !(typeof attempts === 'number' && attempts > 1);
  } catch {
    return false;
  }
}
