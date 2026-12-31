import { refuseCdkdOnlyJsonText } from './template-overlay.js';
import { isNestedRecordName, resolvedStackNameFrom } from '../../../state/nested-stack-name.js';
import { refuseDetachingSource } from '../../../deployment/retained-nested-child.js';
import { readFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import {
  displayAssemblyPath,
  renderAssemblyPathEscape,
  resolveAssemblyPath,
} from '../../../utils/assembly-path.js';
import { refuseUnsettledKeyHoldsOf } from '../../../deployment/unsettled-key-holds.js';
import { hasReadableResources } from '../../../state/malformed-resources-bag.js';
import { nullPrototypeRecord } from '../../../utils/own-keys.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import { type LockRecoveryContext } from '../../../state/lock-contention-message.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../retire-cfn-stack.js';
import { type StackState } from '../../../types/state.js';
import { parseCfnTemplateWithFormat, type TemplateFormat } from '../../yaml-cfn.js';
import {
  type CdkdStateStackTree,
  orphanCommandFor,
  plainOrNotShown,
  quotedOrNotShown,
  quotedRegion,
} from './render.js';

export async function buildCdkdStateStackTree(
  rootStackName: string,
  region: string,
  stateBackend: S3StateBackend,
  prefetchedRootState?: StackState,
  recovery?: LockRecoveryContext
): Promise<CdkdStateStackTree> {
  let rootState: StackState;
  if (prefetchedRootState !== undefined) {
    rootState = prefetchedRootState;
  } else {
    const rootResult = await stateBackend.getState(rootStackName, region);
    if (!rootResult) {
      throw new Error(
        `No cdkd state found for stack ${quotedOrNotShown(rootStackName)} ` +
          `(${quotedRegion(region)}). ` +
          `Cannot build nested-stack tree.`
      );
    }
    rootState = rootResult.state;
  }
  return walkCdkdStateStackTree(rootStackName, region, rootState, stateBackend, recovery);
}

async function walkCdkdStateStackTree(
  stackName: string,
  region: string,
  state: StackState,
  stateBackend: S3StateBackend,
  recovery: LockRecoveryContext | undefined
): Promise<CdkdStateStackTree> {
  const nestedChildren = new Map<string, CdkdStateStackTree>();

  // Returning childless is safe for export only because `runPerStackImportLoop` refuses malformed
  // `resources`.
  if (!hasReadableResources(state)) return { stackName, region, state, nestedChildren };

  for (const [logicalId, entry] of Object.entries(state.resources) as Array<
    [string, (typeof state.resources)[string] | null]
  >) {
    if (entry?.resourceType !== NESTED_STACK_RESOURCE_TYPE) continue;
    const childStackName = `${stackName}~${logicalId}`;
    const childResult = await stateBackend.getState(childStackName, region);
    if (!childResult) {
      const orphan = orphanCommandFor(stackName, region, recovery);
      throw new Error(
        `cdkd state is missing nested-child ${quotedOrNotShown(childStackName)} (${quotedRegion(region)}). ` +
          `Parent stack ${quotedOrNotShown(stackName)} lists ${quotedOrNotShown(logicalId)} as an ` +
          `${NESTED_STACK_RESOURCE_TYPE} row but no child state file exists at ` +
          `${quotedOrNotShown(`cdkd/${childStackName}/${region}/state.json`)}. The cdkd state tree is ` +
          `inconsistent — re-deploy the parent stack to refresh, or drop the parent's record ` +
          `and re-import.${orphan.note}\nDrop it with: ${orphan.command}`
      );
    }
    refuseDetachingSource(childStackName, childResult.state);
    // Check `divergentBodyRegion`, not `state.region`: `getState` normalizes a region-scoped
    // record's region to the key's.
    if (childResult.divergentBodyRegion !== undefined) {
      throw new Error(
        `cdkd state region mismatch: nested-child ${quotedOrNotShown(childStackName)} has ` +
          `state.region=${quotedOrNotShown(childResult.divergentBodyRegion)} but its parent ${quotedOrNotShown(stackName)} ` +
          `is being walked against region=${quotedOrNotShown(region)}. AWS does not support ` +
          `cross-region nested stacks; the state tree appears corrupt — ` +
          `re-deploy the parent stack to refresh.`
      );
    }
    nestedChildren.set(logicalId, {
      ...(await walkCdkdStateStackTree(
        childStackName,
        region,
        childResult.state,
        stateBackend,
        recovery
      )),
      etag: childResult.etag,
    });
  }
  return { stackName, region, state, nestedChildren };
}

export function flattenCdkdStateTreeLeafFirst(
  tree: CdkdStateStackTree
): Array<{ stackName: string; region: string }> {
  const out: Array<{ stackName: string; region: string }> = [];
  walk(tree);
  return out;

  function walk(node: CdkdStateStackTree): void {
    for (const child of node.nestedChildren.values()) {
      walk(child);
    }
    out.push({ stackName: node.stackName, region: node.region });
  }
}

export function flattenCdkdStateTreeRootFirst(
  tree: CdkdStateStackTree
): Array<{ stackName: string; region: string }> {
  const out: Array<{ stackName: string; region: string }> = [];
  walk(tree);
  return out;

  function walk(node: CdkdStateStackTree): void {
    out.push({ stackName: node.stackName, region: node.region });
    for (const child of node.nestedChildren.values()) {
      walk(child);
    }
  }
}

/** A nested child's default is its `AWS::StackName`, so values cdkd resolved survive the export. */
export function cdkd2cfnStackName(
  cdkdStackName: string,
  recordOf?: (
    recordName: string
  ) => { stackInstanceId?: unknown; migratedStackName?: unknown } | null | undefined
): string {
  if (isNestedRecordName(cdkdStackName) && recordOf === undefined) {
    throw new Error(
      `cdkd stack name ${quotedOrNotShown(cdkdStackName)} names a nested stack, whose CloudFormation ` +
        'name derives from its parents; export its root stack, or name this one with --cfn-stack-name.'
    );
  }
  const cfnName =
    recordOf === undefined ? cdkdStackName : resolvedStackNameFrom(cdkdStackName, recordOf);
  if (!/^[a-zA-Z][-a-zA-Z0-9]*$/.test(cfnName)) {
    throw new Error(
      `cdkd stack name ${quotedOrNotShown(cdkdStackName)} maps to CFn stack name ` +
        `${quotedOrNotShown(cfnName)}, which violates ` +
        `the CloudFormation stack-name constraint [a-zA-Z][-a-zA-Z0-9]* (must start with a ` +
        `letter; no '_', '.', '/', or other special characters). Supply an explicit name via ` +
        `--cfn-stack-name (root) or --cfn-child-stack-name '<cdkdName>=<cfnName>' (nested child).`
    );
  }
  return cfnName;
}

export function parseCfnChildStackNameOverrides(values: string[] | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!values || values.length === 0) return out;
  for (const raw of values) {
    const eq = raw.indexOf('=');
    if (eq < 0) {
      throw new Error(
        `--cfn-child-stack-name ${quotedOrNotShown(raw)} is not in '<cdkdName>=<cfnName>' form. ` +
          `Example: --cfn-child-stack-name 'MyApp~Database=my-app-database'.`
      );
    }
    const cdkdName = raw.slice(0, eq).trim();
    const cfnName = raw.slice(eq + 1).trim();
    if (!cdkdName) {
      throw new Error(
        `--cfn-child-stack-name ${quotedOrNotShown(raw)} has an empty cdkd stack name.`
      );
    }
    if (!cfnName) {
      throw new Error(
        `--cfn-child-stack-name ${quotedOrNotShown(raw)} has an empty CFn stack name.`
      );
    }
    if (!/^[a-zA-Z][-a-zA-Z0-9]*$/.test(cfnName)) {
      throw new Error(
        `--cfn-child-stack-name ${quotedOrNotShown(raw)}: CFn stack name ${quotedOrNotShown(cfnName)} must match ` +
          `[a-zA-Z][-a-zA-Z0-9]* (no '~', no '/', no '_', no '.').`
      );
    }
    if (out.has(cdkdName)) {
      throw new Error(
        `--cfn-child-stack-name: duplicate override for cdkd stack ${quotedOrNotShown(cdkdName)}. ` +
          `Pass it once with the final CFn name.`
      );
    }
    out.set(cdkdName, cfnName);
  }
  return out;
}

/** Never return the error's message: it quotes the path back. */
export function fsReadErrorCause(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code)
    ? code
    : 'the file could not be read';
}

function readNestedChildTemplateFile(
  templatePath: string,
  childLogicalId: string
): { template: Record<string, unknown>; format: TemplateFormat } {
  // Do not print the error text: read and parse errors echo the untrusted path or file content.
  let raw: string;
  try {
    raw = readFileSync(templatePath, 'utf-8');
  } catch (err) {
    throw new Error(
      `cdkd export: failed to read nested-stack template for ${quotedOrNotShown(childLogicalId)} at ` +
        `${quotedOrNotShown(templatePath)}: ${fsReadErrorCause(err)}`
    );
  }
  try {
    return parseCfnTemplateWithFormat(raw);
  } catch {
    throw new Error(
      `cdkd export: failed to parse nested-stack template for ${quotedOrNotShown(childLogicalId)} at ` +
        `${quotedOrNotShown(templatePath)}: it is not a template cdkd can parse (the parser's ` +
        `message is not shown, because it quotes the file's own text)`
    );
  }
}

export function indexNestedTemplatePaths(
  template: Record<string, unknown>,
  templateDir: string
): Record<string, string> {
  // Null prototype: a logical id can be `__proto__` or `toString`.
  const result = nullPrototypeRecord<string>();
  const resources = template['Resources'];
  if (!resources || typeof resources !== 'object' || Array.isArray(resources)) return result;
  for (const [logicalId, resource] of Object.entries(resources as Record<string, unknown>)) {
    if (!resource || typeof resource !== 'object' || Array.isArray(resource)) continue;
    const r = resource as { Type?: string; Metadata?: Record<string, unknown> };
    if (r.Type !== NESTED_STACK_RESOURCE_TYPE) continue;
    const assetPath = r.Metadata?.['aws:asset:path'];
    if (typeof assetPath !== 'string' || assetPath.length === 0) continue;
    if (nodePath.isAbsolute(assetPath)) {
      throw new Error(
        `cdkd export: nested-stack ${plainOrNotShown(logicalId)} has ` +
          `Metadata['aws:asset:path']=${displayAssemblyPath(assetPath)} ` +
          `which is absolute. CDK emits relative asset paths for nested templates.`
      );
    }
    // `path.join` folds `..`, so the absolute-path check alone does not contain the path.
    const resolved = resolveAssemblyPath(templateDir, assetPath);
    if (!resolved.contained) {
      throw new Error(
        `cdkd export: nested-stack ${plainOrNotShown(logicalId)} has ` +
          `Metadata['aws:asset:path']=${displayAssemblyPath(assetPath)} which ` +
          `${renderAssemblyPathEscape(resolved, templateDir)}`
      );
    }
    result[logicalId] = resolved.path;
  }
  return result;
}

export interface PerStackImportNode {
  cdkdStackName: string;
  region: string;
  state: StackState;
  template: Record<string, unknown>;
  templateFormat: TemplateFormat;
}

export function buildPerStackImportNodes(
  rootStackName: string,
  rootTemplate: Record<string, unknown>,
  rootNestedTemplatePaths: Record<string, string>,
  rootTemplateFormat: TemplateFormat,
  tree: CdkdStateStackTree,
  recovery?: LockRecoveryContext
): Map<string, PerStackImportNode> {
  if (tree.stackName !== rootStackName) {
    throw new Error(
      `buildPerStackImportNodes: tree root ${quotedOrNotShown(tree.stackName)} does not match ` +
        `expected root stack name ${quotedOrNotShown(rootStackName)}.`
    );
  }
  const out = new Map<string, PerStackImportNode>();
  walk(tree, rootTemplate, rootNestedTemplatePaths, rootTemplateFormat);
  return out;

  function walk(
    node: CdkdStateStackTree,
    nodeTemplate: Record<string, unknown>,
    nodeNestedTemplatePaths: Record<string, string>,
    nodeFormat: TemplateFormat
  ): void {
    refuseCdkdOnlyJsonText(nodeTemplate, node.stackName);
    out.set(node.stackName, {
      cdkdStackName: node.stackName,
      region: node.region,
      state: node.state,
      template: nodeTemplate,
      templateFormat: nodeFormat,
    });
    for (const [childLogicalId, childNode] of node.nestedChildren) {
      const childTemplatePath = nodeNestedTemplatePaths[childLogicalId];
      if (!childTemplatePath) {
        const orphan = orphanCommandFor(childNode.stackName, childNode.region, recovery);
        throw new Error(
          `cdkd export: nested-stack child ${quotedOrNotShown(childLogicalId)} under parent ` +
            `${quotedOrNotShown(node.stackName)} has cdkd state but no Metadata['aws:asset:path'] ` +
            `in the parent template's ${quotedOrNotShown(childLogicalId)} row. The synth output ` +
            `and the cdkd state tree are out of sync — re-deploy the parent stack ` +
            `to refresh, or remove the cdkd state for the orphaned child.${orphan.note}\n` +
            `Remove it with: ${orphan.command}`
        );
      }
      const { template: childTemplate, format: childFormat } = readNestedChildTemplateFile(
        childTemplatePath,
        childLogicalId
      );
      const childNestedPaths = indexNestedTemplatePaths(
        childTemplate,
        nodePath.dirname(childTemplatePath)
      );
      walk(childNode, childTemplate, childNestedPaths, childFormat);
    }
  }
}

export interface NestedStackRow {
  logicalId: string;
  childStackName: string;
}

/** Refuses the export while any nested stack's last rollback never saved its result. */
export async function refuseUnsettledChildKeyHolds(
  stateBackend: Pick<S3StateBackend, 'loadRollbackJournal'>,
  tree: CdkdStateStackTree
): Promise<void> {
  for (const child of tree.nestedChildren.values()) {
    await refuseUnsettledKeyHoldsOf(
      stateBackend,
      child.stackName,
      child.region,
      child.state,
      'cdkd export'
    );
    await refuseUnsettledChildKeyHolds(stateBackend, child);
  }
}

/**
 * Refuses the export, under the stack's lock, when its state changed since it was planned from:
 * exporting the older copy would delete a record another command wrote.
 */
export async function refuseStateChangedSincePlan(
  stateBackend: Pick<S3StateBackend, 'getState'>,
  planned: { stackName: string; region: string; etag?: string | undefined }
): Promise<void> {
  if (planned.etag === undefined) return;
  const fresh = await stateBackend.getState(planned.stackName, planned.region);
  if (fresh?.etag === planned.etag) return;
  throw new Error(
    `The cdkd state of ${quotedOrNotShown(planned.stackName)} (${quotedRegion(planned.region)}) changed ` +
      `while cdkd export was starting: another cdkd command ran on it. No CloudFormation changeset ` +
      `has been submitted and cdkd state is unchanged. Re-run the export to plan from the new state.`
  );
}

/** Every node of `tree` but its root, by stack name. */
export function nestedNodes(tree: CdkdStateStackTree): CdkdStateStackTree[] {
  return [...tree.nestedChildren.values()].flatMap((child) => [child, ...nestedNodes(child)]);
}
