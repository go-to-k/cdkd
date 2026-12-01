import type { CfnStackResourceTree } from '../retire-cfn-stack/types.js';

/**
 * The request `StackId` CloudFormation sent each custom resource that
 * `cdkd import` adopts FROM a CloudFormation stack, keyed by the cdkd stack
 * whose record `buildStackState` writes: the root under its own name, each
 * nested child under its v6 `<parent>~<childLogicalId>` name (the one
 * `importNestedStackChildrenRecursive` saves it as). Each value is the
 * `StackId` of the CloudFormation stack that OWNS the resource, a nested
 * child's being the child stack's ARN. Two sources register:
 * `--migrate-from-cloudformation`'s recursive tree walk (go-to-k/cdkd#7411)
 * and the plain auto-mode lookup of a same-named, still-live stack
 * (go-to-k/cdkd#7478).
 *
 * A handler can key what it wrote on that value (CDK's
 * `Custom::S3BucketNotifications` on an imported bucket deletes only the
 * configurations under its `<StackId>-` prefix), so the record must carry it
 * as `customResourceStackId` from the import on, or every later `Update` /
 * `Delete` sends cdkd's legacy per-logical-id value instead.
 *
 * It applies to a row only when CloudFormation reports THAT physical id under
 * THAT logical id (`migratedStackIdFor`): a `--resource` override pointing the
 * logical id at another resource is not one this stack created.
 *
 * Held for ONE import run: `importCommand` registers it right after the
 * CloudFormation read and clears it in its outer `finally`. An import with no
 * CloudFormation source registers nothing, so its records keep the legacy
 * absence (or carry a prior record's value, `buildStackState`).
 */
interface RegisteredStack {
  stackId: string;
  /** `logicalId -> physicalId` as CloudFormation reported this stack's own resources. */
  resources: ReadonlyMap<string, string>;
}

// region -> cdkd stack name -> registration. Nested, so no composite string key.
const migratedStackIds = new Map<string, Map<string, RegisteredStack>>();

/** Record every stack of `tree` that reported a `StackId`, root first. */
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
      // Nested children live in the parent's region (`nested.ts`).
      walk(`${cdkdStackName}~${childLogicalId}`, child);
    }
  };
  walk(rootStackName, tree);
}

/**
 * The CloudFormation `StackId` for the cdkd stack's resource, if this run
 * registered one AND CloudFormation reports `physicalId` under `logicalId`.
 */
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

/** Forget every registration (end of an import run). */
export function clearMigratedStackIds(): void {
  migratedStackIds.clear();
}
