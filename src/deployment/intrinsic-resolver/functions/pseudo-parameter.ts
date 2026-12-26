import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import { stackIdArn } from '../stack-id-arn.js';
import { markNonRetryable } from '../../retryable-errors.js';
import {
  isNestedRecordName,
  UnresolvedNestedStackNameError,
} from '../../../state/nested-stack-name.js';
import { resolvePseudoParameterValue } from '../pseudo-parameter-values.js';
import { type ResolverContext, effectiveAccountInfoRegion, getAccountInfo } from '../support.js';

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
  return resolvePseudoParameterValue(name, {
    // Not `getAccountInfo`'s region: it refuses when STS cannot name the account.
    region: effectiveAccountInfoRegion(resolver.resolverRegion),
    accountId: async () => (await getAccountInfo(resolver.resolverRegion)).accountId,
    stackName: async () => (await pseudoStackName(context)) ?? 'UnknownStack',
    stackId: () =>
      stackIdArn(resolver, {
        resolveStackName: () => pseudoStackName(context),
        stackIdTail: context?.stackIdTail,
        stackIdOverride: context?.stackIdOverride,
      }),
  });
}
