import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import {
  type CfnStackResourceRow,
  readCfnStackResources,
} from '../../../utils/cfn-stack-resources.js';
import { getLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { isPasteableIdent, safeMsg } from '../../../utils/display-safe.js';
import { commandHole } from '../../../utils/pasteable-command.js';
import { NESTED_STACK_RESOURCE_TYPE, type CfnStackResourceTree } from './types.js';

export async function getCloudFormationResourceTree(
  rootStackName: string,
  cfnClient: CloudFormationClient
): Promise<CfnStackResourceTree> {
  return walkCfnStackTree(rootStackName, rootStackName, cfnClient);
}

async function walkCfnStackTree(
  stackName: string,
  physicalId: string,
  cfnClient: CloudFormationClient
): Promise<CfnStackResourceTree> {
  const { rows, incomplete } = await readCfnStackResources(cfnClient, physicalId);
  // A migration that goes on without a row deletes the stack and leaves its resource unmanaged.
  if (incomplete !== undefined) throw incomplete;
  const resources = new Map<string, string>();
  const nestedChildren: { logicalId: string; childArn: string }[] = [];
  // A row's StackId is the owning stack's ARN, the one CloudFormation sent that stack's custom
  // resources.
  let stackId: string | undefined;
  for (const r of rows) {
    if (stackId === undefined && typeof r.StackId === 'string' && r.StackId.length > 0) {
      stackId = r.StackId;
    }
    if (!r.LogicalResourceId || !r.PhysicalResourceId) continue;
    resources.set(r.LogicalResourceId, r.PhysicalResourceId);
    if (r.ResourceType === NESTED_STACK_RESOURCE_TYPE) {
      nestedChildren.push({ logicalId: r.LogicalResourceId, childArn: r.PhysicalResourceId });
    }
  }
  const childPairs = await Promise.all(
    nestedChildren.map(async ({ logicalId, childArn }) => ({
      logicalId,
      node: await walkCfnStackTree(childArn, childArn, cfnClient),
    }))
  );
  const nested = new Map<string, CfnStackResourceTree>();
  for (const { logicalId, node } of childPairs) {
    nested.set(logicalId, node);
  }
  return { stackName, physicalId, ...(stackId !== undefined && { stackId }), resources, nested };
}

export interface ReplacedCfnResource {
  nestedPath: string[];
  logicalId: string;
  before: string;
  after: string;
}

export function findReplacedCfnResources(
  before: CfnStackResourceTree,
  after: CfnStackResourceTree,
  nestedPath: string[] = []
): ReplacedCfnResource[] {
  const replaced: ReplacedCfnResource[] = [];
  for (const [logicalId, beforeId] of before.resources) {
    const afterId = after.resources.get(logicalId);
    if (afterId !== undefined && afterId !== beforeId) {
      replaced.push({ nestedPath, logicalId, before: beforeId, after: afterId });
    }
  }
  for (const [childLogicalId, beforeChild] of before.nested) {
    const afterChild = after.nested.get(childLogicalId);
    if (afterChild) {
      replaced.push(
        ...findReplacedCfnResources(beforeChild, afterChild, [...nestedPath, childLogicalId])
      );
    }
  }
  return replaced;
}

/**
 * Speculative lookup on every auto import: never throw (a missing stack or missing IAM permission
 * is normal), so import can fall back.
 */
export async function tryGetCloudFormationResourceMap(
  stackName: string,
  cfnClient: CloudFormationClient
): Promise<CfnStackResourceMap | null> {
  const logger = getLogger();
  let rows: readonly CfnStackResourceRow[];
  try {
    const read = await readCfnStackResources(cfnClient, stackName);
    rows = read.rows;
    if (read.incomplete !== undefined) {
      logger.warn(
        safeMsg`Read only the first ${rows.length} resources of ${subjectOf(stackName)} ` +
          safeMsg`(${describeAwsFailure(read.incomplete).detail}).\n` +
          `Falling back to per-resource lookup for the others; resources whose physical name ` +
          `CloudFormation generated may be reported as not found. Grant ` +
          `cloudformation:ListStackResources, ` +
          safeMsg`or pass --auto with --resource ${commandHole('LogicalId')}=${commandHole('physicalId')} for those resources.`
      );
    }
  } catch (err) {
    if (isStackNotFoundError(err)) {
      logger.debug(`No CloudFormation stack named '${stackName}'.`);
      return null;
    }
    const reason = describeAwsFailure(err).detail;
    logger.warn(
      `Could not read ${subjectOf(stackName)} to resolve physical IDs (${reason}).\n` +
        `Falling back to per-resource lookup; resources whose physical name CloudFormation ` +
        `generated may be reported as not found. Grant cloudformation:DescribeStackResources, ` +
        `or pass --auto with --resource ${commandHole('LogicalId')}=${commandHole('physicalId')} for those resources.`
    );
    return null;
  }

  const resources = new Map<string, string>();
  let stackId: string | undefined;
  for (const r of rows) {
    if (stackId === undefined && typeof r.StackId === 'string' && r.StackId.length > 0) {
      stackId = r.StackId;
    }
    if (!r.LogicalResourceId || !r.PhysicalResourceId) continue;
    resources.set(r.LogicalResourceId, r.PhysicalResourceId);
  }
  return { resources, ...(stackId !== undefined && { stackId }) };
}

/** Keeps the stack name out of the remedy's quoting and line: pasted text could run or redirect. */
function subjectOf(stackName: string): string {
  return isPasteableIdent(stackName)
    ? `CloudFormation stack '${stackName}'`
    : 'a CloudFormation stack whose name is not a plain identifier';
}

export interface CfnStackResourceMap {
  resources: Map<string, string>;
  stackId?: string | undefined;
}

export function isStackNotFoundError(err: unknown): boolean {
  const name = (err as { name?: string } | undefined)?.name;
  const message = (err as { message?: string } | undefined)?.message ?? '';
  return name === 'ValidationError' && /does not exist/i.test(message);
}
