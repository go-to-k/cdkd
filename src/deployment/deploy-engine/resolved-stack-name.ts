import type { DeployEngineOptions } from './options.js';
import type { StackState } from '../../types/state.js';
import type { StackInstanceIdentity } from '../../state/stack-instance-id.js';
import { isNestedRecordName, resolvedChildStackName } from '../../state/nested-stack-name.js';

/** `undefined` for a nested child whose parent's name is unknown, so the resolver refuses. */
export function engineResolvedStackName(
  parent: DeployEngineOptions['parentStackInfo'],
  identity: { stackInstanceId?: unknown; migratedStackName?: unknown } | null | undefined,
  stackName: string
): string | undefined {
  if (parent === undefined) return isNestedRecordName(stackName) ? undefined : stackName;
  const parentName =
    parent.parentResolvedStackName?.() ??
    (isNestedRecordName(parent.parentStack) ? undefined : parent.parentStack);
  if (parentName === undefined) return undefined;
  return resolvedChildStackName(parentName, parent.parentLogicalId, identity, stackName);
}

type RunIdentity = Pick<
  StackState,
  'stackInstanceId' | 'stackIdFromInstance' | 'migratedStackName' | 'migratedStackId'
>;

/** The record identity a run's `AWS::StackName` / `AWS::StackId` derive from. */
export function engineRunIdentity(
  currentState: RunIdentity,
  firstDeployIdentity: StackInstanceIdentity | undefined
): RunIdentity {
  if (currentState.stackInstanceId !== undefined || firstDeployIdentity === undefined) {
    return currentState;
  }
  return {
    stackInstanceId: firstDeployIdentity.stackInstanceId,
    ...(firstDeployIdentity.stackIdFromInstance && { stackIdFromInstance: true }),
    ...(currentState.migratedStackName !== undefined && {
      migratedStackName: currentState.migratedStackName,
    }),
    ...(currentState.migratedStackId !== undefined && {
      migratedStackId: currentState.migratedStackId,
    }),
  };
}
