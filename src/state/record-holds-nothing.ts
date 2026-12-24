import { isReadableBag, type StackState } from '../types/state.js';

export const isEmptyBag = (value: object): boolean =>
  isReadableBag(value) && Object.keys(value).length === 0;

export const isEmptyList = (value: unknown): boolean =>
  value === undefined || (Array.isArray(value) && value.length === 0);

/**
 * True for the record a rolled-back first deploy leaves. A malformed bag answers false. A
 * resource-free stack still imports when an output reads the import, so outputs count too.
 */
export function recordHoldsNothing(state: StackState): boolean {
  return (
    isEmptyBag(state.resources) &&
    isEmptyBag(state.outputs) &&
    (state.skippedOutputs === undefined || isEmptyBag(state.skippedOutputs)) &&
    isEmptyList(state.orphans) &&
    isEmptyList(state.supersededResources) &&
    isEmptyList(state.pendingMovesOut)
  );
}
