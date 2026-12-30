import type { ResourceState } from '../../types/state.js';
import { maskedPropertyInputFingerprintsOf } from '../masked-property-fingerprints/records.js';
import {
  maskedPropertySpelledFingerprintsOf,
  withRevertedOutputs,
} from '../masked-property-fingerprints/spelled-references.js';
import type { RollbackExecutorContext } from './types.js';

/** `restored`, marked by what this run or, for a completed update, `current` was sent. */
export function markRevertedOutputs(
  ctx: Pick<
    RollbackExecutorContext,
    'nestedChildRevert' | 'nestedChildStack' | 'sentInputs' | 'sentReferences'
  >,
  logicalId: string,
  restored: ResourceState,
  current?: ResourceState
): ResourceState {
  const inChild = ctx.nestedChildRevert === true || ctx.nestedChildStack !== undefined;
  return withRevertedOutputs(
    restored,
    ctx.sentReferences?.(logicalId) ?? (current && maskedPropertySpelledFingerprintsOf(current)),
    inChild
      ? (ctx.sentInputs?.(logicalId) ?? (current && maskedPropertyInputFingerprintsOf(current)))
      : undefined
  );
}
