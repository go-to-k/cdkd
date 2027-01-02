import {
  type CloudFormationClient,
  DescribeStackResourcesCommand,
  ListStackResourcesCommand,
  type StackResource,
} from '@aws-sdk/client-cloudformation';

export type CfnStackResourceRow = Pick<
  StackResource,
  'StackId' | 'LogicalResourceId' | 'PhysicalResourceId' | 'ResourceType'
>;

export interface CfnStackResourceRows {
  rows: readonly CfnStackResourceRow[];
  /** Why `rows` may miss resources: the stack fills the first answer and the full list failed. */
  incomplete?: unknown;
}

/** DescribeStackResources returns at most this many rows of a named stack, with no next page. */
export const DESCRIBE_STACK_RESOURCES_LIMIT = 100;

/**
 * `stack` is a name or an ARN. Lists only a stack that fills the first answer, which needs one
 * more permission, and not when `enough` holds for that answer.
 */
export async function readCfnStackResources(
  client: Pick<CloudFormationClient, 'send'>,
  stack: string,
  enough?: (rows: readonly CfnStackResourceRow[]) => boolean
): Promise<CfnStackResourceRows> {
  const first =
    (await client.send(new DescribeStackResourcesCommand({ StackName: stack }))).StackResources ??
    [];
  if (first.length < DESCRIBE_STACK_RESOURCES_LIMIT || enough?.(first) === true) {
    return { rows: first };
  }
  const stackId = first.find((r) => r.StackId)?.StackId;
  const rows: CfnStackResourceRow[] = [];
  try {
    let token: string | undefined;
    do {
      const page = await client.send(
        new ListStackResourcesCommand({
          StackName: stackId ?? stack,
          ...(token !== undefined && { NextToken: token }),
        })
      );
      for (const row of page.StackResourceSummaries ?? []) {
        rows.push({ ...row, ...(stackId !== undefined && { StackId: stackId }) });
      }
      token = page.NextToken;
    } while (token !== undefined && token !== '');
  } catch (incomplete) {
    return { rows: first, incomplete };
  }
  return { rows };
}
