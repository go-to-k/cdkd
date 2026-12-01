import type { CfnStackResourceTree } from '../retire-cfn-stack/types.js';

/**
 * go-to-k/cdkd#7411: the request `StackId` CloudFormation sent each custom
 * resource a `cdkd import --migrate-from-cloudformation` adopts, keyed by the
 * cdkd stack whose record `buildStackState` writes: the root under its own
 * name, each nested child under its v6 `<parent>~<childLogicalId>` name (the
 * one `importNestedStackChildrenRecursive` saves it as). Each value is the
 * `StackId` of the CloudFormation stack that OWNS the resource, a nested
 * child's being the child stack's ARN.
 *
 * A handler can key what it wrote on that value (CDK's
 * `Custom::S3BucketNotifications` on an imported bucket deletes only the
 * configurations under its `<StackId>-` prefix), so the record must carry it
 * as `customResourceStackId` from the import on, or every later `Update` /
 * `Delete` sends cdkd's legacy per-logical-id value instead.
 *
 * Held for ONE import run: `importCommand` registers it right after the
 * migration's resource-tree walk and clears it in its outer `finally`. A
 * plain `cdkd import` registers nothing, so its records keep the legacy
 * absence (or carry a prior record's value, `buildStackState`).
 */
const migratedStackIds = new Map<string, string>();

function keyOf(stackName: string, region: string): string {
  return `${region}\u0000${stackName}`;
}

/** Record every stack of `tree` that reported a `StackId`, root first. */
export function registerMigratedStackIds(
  rootStackName: string,
  region: string,
  tree: CfnStackResourceTree
): void {
  const walk = (cdkdStackName: string, node: CfnStackResourceTree): void => {
    if (typeof node.stackId === 'string' && node.stackId.length > 0) {
      migratedStackIds.set(keyOf(cdkdStackName, region), node.stackId);
    }
    for (const [childLogicalId, child] of node.nested) {
      // Nested children live in the parent's region (`nested.ts`).
      walk(`${cdkdStackName}~${childLogicalId}`, child);
    }
  };
  walk(rootStackName, tree);
}

/** The migrated CloudFormation `StackId` for the cdkd stack, if this run registered one. */
export function migratedStackIdFor(stackName: string, region: string): string | undefined {
  return migratedStackIds.get(keyOf(stackName, region));
}

/** Forget every registration (end of an import run). */
export function clearMigratedStackIds(): void {
  migratedStackIds.clear();
}
