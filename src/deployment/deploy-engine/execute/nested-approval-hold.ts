import type { ResourceChange } from '../../../types/state.js';
import type { DagExecutor } from '../../dag-executor.js';
import {
  withNestedApprovalRelease,
  withoutNestedApprovalRelease,
} from '../../nested-approval-scope.js';
import type { DeployEngineOptions } from '../options.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

/**
 * Holds only rows nested rows do not wait on; rows they read from must run first for the child's
 * plan.
 */
export function holdForNestedApprovals(
  options: Pick<DeployEngineOptions, 'requireApproval' | 'approveDeployment' | 'onApprovalSettled'>,
  executor: DagExecutor<ResourceChange>,
  ids: readonly string[],
  changes: ReadonlyMap<string, ResourceChange>
): <T>(node: { id: string; data: ResourceChange }, provision: () => Promise<T>) => Promise<T> {
  const asks =
    (options.requireApproval ?? 'never') !== 'never' &&
    options.approveDeployment !== undefined &&
    options.approveDeployment.autoApproves !== true;
  if (!asks || !ids.some((id) => isNestedRowWrite(changes.get(id)))) {
    options.onApprovalSettled?.();
    return (_node, provision) => withoutNestedApprovalRelease(provision);
  }

  executor.holdUntilReleased((node) => isNestedRowWrite(node.data));
  void executor.holdOpened().then(() => options.onApprovalSettled?.());

  // Only a gate row's child may release; otherwise a nested row could release an outer stack's
  // hold.
  return (node, provision) =>
    isNestedRowWrite(node.data)
      ? withNestedApprovalRelease(() => executor.releaseGate(node.id), provision)
      : withoutNestedApprovalRelease(provision);
}

function isNestedRowWrite(change: ResourceChange | undefined): boolean {
  return (
    change?.resourceType === NESTED_STACK_TYPE &&
    (change.changeType === 'CREATE' || change.changeType === 'UPDATE')
  );
}
