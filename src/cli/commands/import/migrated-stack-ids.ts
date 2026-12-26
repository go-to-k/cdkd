import type { CfnStackResourceTree } from '../retire-cfn-stack/types.js';
import { isCfnStackName } from '../../../state/nested-stack-name.js';
import { cfnStackIdTailOf } from '../../../state/stack-id-tail.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';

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

/**
 * Records the CloudFormation StackId a migrated stack keeps as its `AWS::StackId`, or drops an
 * earlier record's: it is no evidence about this CloudFormation stack.
 */
export function withMigratedStackId(
  state: { migratedStackId?: string },
  stackId: string | undefined,
  stackLabel: string,
  logger: { warn(message: string): void }
): void {
  if (cfnStackIdTailOf(stackId) !== undefined) {
    state.migratedStackId = stackId!;
    return;
  }
  delete state.migratedStackId;
  logger.warn(
    safeMsg`Could not read the CloudFormation StackId of stack ${displaySafe(stackLabel)}; ` +
      'its AWS::StackId becomes the value cdkd derives, so resources built from it may change.'
  );
}

const STACK_ARN_NAME = /^arn:[^:]+:cloudformation:[^:]*:[^:]*:stack\/([^/]+)\/[^/]+$/;

/** A CloudFormation stack's name from its StackId; `undefined` for anything else. */
export function cfnStackNameOfArn(stackId: string | undefined): string | undefined {
  const name = stackId === undefined ? undefined : STACK_ARN_NAME.exec(stackId)?.[1];
  return isCfnStackName(name) ? name : undefined;
}
