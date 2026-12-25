import {
  type CloudFormationClient,
  DescribeStackResourcesCommand,
  DescribeStacksCommand,
} from '@aws-sdk/client-cloudformation';

/** The stack name of a CloudFormation `ExportingStackId` ARN, or `undefined` when it is not one. */
export function cfnStackNameOfStackId(stackId: string | undefined): string | undefined {
  if (stackId === undefined) return undefined;
  const match = /^arn:[^:]+:cloudformation:[^:]*:[^:]*:stack\/([^/]+)\/[^/]+$/.exec(stackId);
  return match?.[1];
}

/** The parent's first `DescribeStackResources` page has no row for the child (mid-update, or past 100 resources). */
export class NestedStackNotListedError extends Error {
  constructor() {
    super('the parent stack does not list this nested stack');
    this.name = 'NestedStackNotListedError';
  }
}

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

/** What a `DescribeStacks` read of one CloudFormation stack says about where it is nested. */
export interface CfnStackPlacement {
  readonly stackId: string;
  readonly parentId?: string | undefined;
}

export type CfnPlacementReader = (stackId: string) => Promise<CfnStackPlacement>;

export function describeStacksPlacementReader(client: CloudFormationClient): CfnPlacementReader {
  return async (stackId) => {
    const res = await client.send(new DescribeStacksCommand({ StackName: stackId }));
    const stack = res.Stacks?.[0];
    if (!stack) throw new Error('DescribeStacks returned no stack');
    return { stackId: stack.StackId ?? stackId, parentId: stack.ParentId };
  };
}

/**
 * The cdkd record name `cdkd import --migrate-from-cloudformation` gives this CloudFormation
 * stack: its own name at the root, `<parent record>~<logicalId>` for a nested child, the logical
 * id being the one the parent's `DescribeStackResources` lists, as the import's resource tree reads.
 */
export async function cdkdRecordNameOfCfnStack(
  placement: CfnStackPlacement,
  client: CloudFormationClient,
  readPlacement: CfnPlacementReader
): Promise<string> {
  const ownName = cfnStackNameOfStackId(placement.stackId);
  if (ownName === undefined) throw new Error('the stack id is not a CloudFormation stack ARN');
  if (placement.parentId === undefined || placement.parentId === '') return ownName;
  const res = await client.send(
    new DescribeStackResourcesCommand({ StackName: placement.parentId })
  );
  const row = (res.StackResources ?? []).find(
    (r) => r.ResourceType === NESTED_STACK_TYPE && r.PhysicalResourceId === placement.stackId
  );
  if (row?.LogicalResourceId === undefined || row.LogicalResourceId === '') {
    throw new NestedStackNotListedError();
  }
  const parentName = await cdkdRecordNameOfCfnStack(
    await readPlacement(placement.parentId),
    client,
    readPlacement
  );
  return `${parentName}~${row.LogicalResourceId}`;
}
