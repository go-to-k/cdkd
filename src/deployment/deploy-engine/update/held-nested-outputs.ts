import type { CloudFormationTemplate } from '../../../types/resource.js';
import { liveHoldsFreshLeaves } from '../../deploy-value-equality.js';
import { attributeReads } from '../../nested-output-digests.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../../rollback-executor/types.js';
import type { ComparedUpdate } from './compare-record.js';
import type { ResolvedUpdateInputs } from './resolve-inputs.js';

/**
 * Adds to `settled`, and returns, the properties whose secret outputs of nested stacks AWS reports
 * as this deploy would send them: a run that nothing can compare with the last one is no reason to
 * send. Without a `template`, the update may not be skipped, and nothing is read.
 */
export async function settleHeldNestedOutputs(
  settled: Set<string>,
  template: CloudFormationTemplate | false | undefined,
  resolved: ResolvedUpdateInputs,
  { otherFreshAt, pendingParameterLeaves, readOnce }: ComparedUpdate
): Promise<ReadonlySet<string>> {
  const { resourceType, resolvedProps, desiredProps, conditions } = resolved;
  const held = new Set<string>();
  if (!template || resourceType === NESTED_STACK_RESOURCE_TYPE) return held;
  for (const key of Object.keys(resolvedProps)) {
    const fresh = settled.has(key) ? [] : otherFreshAt(key);
    if (fresh.length === 0) continue;
    const nested = attributeReads(desiredProps[key], conditions).every(([id]) => {
      const read = template.Resources?.[id];
      return read === undefined || read.Type === NESTED_STACK_RESOURCE_TYPE;
    });
    if (!nested) return held;
    const answer = await readOnce();
    if ('failure' in answer || !Object.hasOwn(answer.live, key)) return held;
    const leaves = [...fresh, ...(pendingParameterLeaves.get(key) ?? [])];
    if (!liveHoldsFreshLeaves(answer.live, resolved, key, leaves)) return held;
    settled.add(key);
    held.add(key);
  }
  return held;
}
