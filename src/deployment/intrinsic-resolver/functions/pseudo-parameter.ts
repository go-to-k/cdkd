import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import { derivePartitionAndUrlSuffix } from '../../../utils/aws-partition.js';
import { stackIdArn } from '../stack-id-arn.js';
import { markNonRetryable } from '../../retryable-errors.js';
import {
  isNestedRecordName,
  UnresolvedNestedStackNameError,
} from '../../../state/nested-stack-name.js';
import {
  AWS_NO_VALUE,
  type ResolverContext,
  effectiveAccountInfoRegion,
  getAccountInfo,
} from '../support.js';

/** The one reader of a context's `AWS::StackName`; a nested record name is never served. */
export async function pseudoStackName(
  context: Pick<ResolverContext, 'stackName' | 'resolvedStackName'> | undefined
): Promise<string | undefined> {
  let resolved: string | undefined;
  try {
    resolved = await context?.resolvedStackName?.();
  } catch (error) {
    throw error instanceof Error ? markNonRetryable(error) : error;
  }
  if (resolved !== undefined) return resolved;
  const recordName = context?.stackName;
  if (recordName !== undefined && isNestedRecordName(recordName)) {
    throw markNonRetryable(new UnresolvedNestedStackNameError());
  }
  return recordName;
}

export async function resolvePseudoParameter(
  resolver: IntrinsicFunctionResolver,
  name: string,
  context?: ResolverContext
): Promise<string | string[] | symbol | undefined> {
  switch (name) {
    // No `getAccountInfo` for region/partition: it refuses when STS cannot name the account.
    case 'AWS::Region':
      return effectiveAccountInfoRegion(resolver.resolverRegion);

    case 'AWS::AccountId': {
      const accountInfo = await getAccountInfo(resolver.resolverRegion);
      return accountInfo.accountId;
    }

    case 'AWS::Partition':
      return derivePartitionAndUrlSuffix(effectiveAccountInfoRegion(resolver.resolverRegion))
        .partition;

    case 'AWS::StackName':
      return (await pseudoStackName(context)) ?? 'UnknownStack';

    case 'AWS::StackId': {
      return stackIdArn(resolver, {
        resolveStackName: () => pseudoStackName(context),
        stackIdTail: context?.stackIdTail,
        stackIdOverride: context?.stackIdOverride,
      });
    }

    case 'AWS::URLSuffix':
      return derivePartitionAndUrlSuffix(resolver.resolverRegion).urlSuffix;

    case 'AWS::NotificationARNs':
      return [];

    case 'AWS::NoValue':
      return AWS_NO_VALUE;

    default:
      return undefined;
  }
}
