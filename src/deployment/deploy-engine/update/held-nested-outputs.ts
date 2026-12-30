import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceChange } from '../../../types/state.js';
import { liveHoldsFreshLeaves } from '../../deploy-value-equality.js';
import { attributeReads } from '../../nested-output-digests.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../../rollback-executor/types.js';
import type { ComparedUpdate } from './compare-record.js';
import type { ResolvedUpdateInputs } from './resolve-inputs.js';

/** Adds to `settled`, and returns, the properties whose secret outputs of nested stacks AWS holds. */
export async function settleHeldNestedOutputs(
  settled: Set<string>,
  template: CloudFormationTemplate | false | undefined,
  resolved: ResolvedUpdateInputs,
  { otherFreshAt, pendingParameterLeaves, readOnce }: ComparedUpdate,
  plan: ReadonlyMap<string, ResourceChange> | undefined
): Promise<ReadonlySet<string>> {
  const { resourceType, resolvedProps, desiredProps, conditions } = resolved;
  const held = new Set<string>();
  if (!template || resourceType === NESTED_STACK_RESOURCE_TYPE) return held;
  for (const key of Object.keys(resolvedProps)) {
    const fresh = settled.has(key) ? [] : otherFreshAt(key);
    if (fresh.length === 0) continue;
    const reads = attributeReads(desiredProps[key], conditions);
    if (!reads.some(([id]) => template.Resources?.[id]?.Type === NESTED_STACK_RESOURCE_TYPE)) {
      continue;
    }
    const unmoved = reads.every(([id]) => {
      const read = template.Resources?.[id];
      return (
        read === undefined ||
        read.Type === NESTED_STACK_RESOURCE_TYPE ||
        plan?.get(id)?.changeType === 'NO_CHANGE'
      );
    });
    if (!unmoved) return held;
    const answer = await readOnce();
    if ('failure' in answer || !Object.hasOwn(answer.live, key)) return held;
    const leaves = [...fresh, ...(pendingParameterLeaves.get(key) ?? [])];
    // AWS can report a list in another order.
    if (leaves.some(({ path }) => path.some((part) => typeof part === 'number'))) return held;
    if (!liveHoldsFreshLeaves(answer.live, resolved, key, leaves)) return held;
    settled.add(key);
    held.add(key);
  }
  return held;
}
