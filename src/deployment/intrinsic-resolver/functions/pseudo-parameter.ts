import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import { derivePartitionAndUrlSuffix } from '../../../utils/aws-partition.js';
import { stackIdArn } from '../stack-id-arn.js';
import {
  AWS_NO_VALUE,
  type ResolverContext,
  effectiveAccountInfoRegion,
  getAccountInfo,
} from '../support.js';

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
      return context?.stackName ?? 'UnknownStack';

    case 'AWS::StackId': {
      return stackIdArn(resolver, {
        stackName: context?.stackName,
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
