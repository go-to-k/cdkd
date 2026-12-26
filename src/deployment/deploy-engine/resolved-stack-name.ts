import type { DeployEngineOptions } from './options.js';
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
