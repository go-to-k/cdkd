import type { ResourceChange } from '../../../types/state.js';
import type { DagExecutor } from '../../dag-executor.js';
import { withNestedApprovalRelease } from '../../nested-approval-scope.js';
import type { DeployEngineOptions } from '../options.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

/**
 * go-to-k/cdkd#7312: under `--require-approval`, a nested child asks its own
 * question when its row runs, after this stack's approval. Until each child
 * has asked, this stack starts none of its rows that the nested rows do not
 * wait on, so a "no" (or a refusal to ask without a terminal) leaves them
 * untouched. The rows a nested row reads from (its `Parameters`, its
 * `DependsOn`) still run first: the child's plan needs their values.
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
  changes: ReadonlyMap<string, ResourceChange>,
  dependencies: ReadonlyMap<string, ReadonlySet<string>>
): <T>(id: string, provision: () => Promise<T>) => Promise<T> {
  const asks =
    (options.requireApproval ?? 'never') !== 'never' &&
    options.approveDeployment !== undefined &&
    options.approveDeployment.autoApproves !== true;
  const gate = asks
    ? ids.filter((id) => {
        const change = changes.get(id);
        return (
          change?.resourceType === NESTED_STACK_TYPE &&
          (change.changeType === 'CREATE' || change.changeType === 'UPDATE')
        );
      })
    : [];
  if (gate.length === 0) {
    options.onApprovalSettled?.();
    return (_id, provision) => provision();
  }

  // What the nested rows wait on (transitively) runs; everything else waits.
  const upstream = new Set<string>();
  const walk = (id: string): void => {
    for (const dep of dependencies.get(id) ?? []) {
      if (upstream.has(dep)) continue;
      upstream.add(dep);
      walk(dep);
    }
  };
  for (const id of gate) walk(id);
  const gateSet = new Set(gate);
  executor.holdUntilReleased(
    ids.filter((id) => !gateSet.has(id) && !upstream.has(id)),
    gate
  );
  void executor.holdOpened().then(() => options.onApprovalSettled?.());

  return (id, provision) =>
    gateSet.has(id)
      ? withNestedApprovalRelease(() => executor.releaseGate(id), provision)
      : provision();
}
