import type { ResourceChange } from '../../../types/state.js';
import type { DagExecutor } from '../../dag-executor.js';
import {
  withNestedApprovalRelease,
  withoutNestedApprovalRelease,
} from '../../nested-approval-scope.js';
import type { DeployEngineOptions } from '../options.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

/**
 * go-to-k/cdkd#7312: under `--require-approval`, a nested child asks its own
 * question when its row runs, after this stack's approval. Until each child
 * has asked, this stack starts none of its rows that the nested rows do not
 * wait on, so a "no" (or a refusal to ask without a terminal) leaves them
 * untouched. The rows a nested row reads from (its `Parameters`, its
 * `DependsOn`) still run first: the child's plan needs their values. A
 * nested row that only becomes a write after the hold opened asks late.
 *
 * Nothing is held when no question can be asked (`never`, no approver,
 * `--yes`) or no nested row is created or updated, so an ordinary deploy is
 * unchanged.
 *
 * `onApprovalSettled` (this stack is itself a nested child) is called once
 * this stack's question and every one its nested rows ask are behind it; the
 * parent's release it calls is idempotent.
 * Returns the wrapper every node's provisioning runs through.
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

  // A row added during the run (a lost child, a promoted reader) is held
  // too, and a nested row among them is a gate (see `DagExecutor.hold`).
  executor.holdUntilReleased((node) => isNestedRowWrite(node.data));
  void executor.holdOpened().then(() => options.onApprovalSettled?.());

  // Only a gate row's child may release; every other row runs with no
  // release bound, so a nested row reached outside a gate cannot release an
  // outer stack's hold.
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
