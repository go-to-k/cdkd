import type { CfnStackResourceTree } from '../retire-cfn-stack/types.js';
import { isCfnStackName } from '../../../state/nested-stack-name.js';

/**
 * StackId per owning stack (nested: child ARN); handlers key data on it. Held for one import run,
 * cleared in finally.
 */
interface RegisteredStack {
  stackId: string;
  resources: ReadonlyMap<string, string>;
}

const migratedStackIds = new Map<string, Map<string, RegisteredStack>>();

export function registerMigratedStackIds(
  rootStackName: string,
  region: string,
  tree: Pick<CfnStackResourceTree, 'stackId' | 'resources' | 'nested'>
): void {
  const walk = (
    cdkdStackName: string,
    node: Pick<CfnStackResourceTree, 'stackId' | 'resources' | 'nested'>
  ): void => {
    if (typeof node.stackId === 'string' && node.stackId.length > 0) {
      let byStack = migratedStackIds.get(region);
      if (byStack === undefined) {
        byStack = new Map();
        migratedStackIds.set(region, byStack);
      }
      byStack.set(cdkdStackName, { stackId: node.stackId, resources: node.resources });
    }
    for (const [childLogicalId, child] of node.nested) {
      walk(`${cdkdStackName}~${childLogicalId}`, child);
    }
  };
  walk(rootStackName, tree);
}

export function migratedStackIdFor(
  stackName: string,
  region: string,
  logicalId: string,
  physicalId: string | undefined
): string | undefined {
  const registered = migratedStackIds.get(region)?.get(stackName);
  if (registered === undefined || physicalId === undefined) return undefined;
  return registered.resources.get(logicalId) === physicalId ? registered.stackId : undefined;
}

export function clearMigratedStackIds(): void {
  migratedStackIds.clear();
}

const STACK_ARN_NAME = /^arn:[^:]+:cloudformation:[^:]*:[^:]*:stack\/([^/]+)\/[^/]+$/;

/** A CloudFormation stack's name from its StackId; `undefined` for anything else. */
export function cfnStackNameOfArn(stackId: string | undefined): string | undefined {
  const name = stackId === undefined ? undefined : STACK_ARN_NAME.exec(stackId)?.[1];
  return isCfnStackName(name) ? name : undefined;
}
