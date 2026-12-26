import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { cfnStackIdTailOf, LEGACY_STACK_ID_TAIL } from '../../state/stack-id-tail.js';
import { markNonRetryable } from '../retryable-errors.js';
import { getAccountInfo } from './account-drain.js';

/**
 * `Ref: AWS::StackId` and custom resource `StackId` must both use this so they name the stack
 * identically.
 */
export async function stackIdArn(
  resolver: { readonly resolverRegion: string },
  stack: {
    stackName?: string | undefined;
    /** Read only when no override answers, so an unknown name never refuses an overridden id. */
    resolveStackName?: (() => Promise<string | undefined>) | undefined;
    /** A tail, or a migrated stack's whole CloudFormation StackId (`stackIdTailOf`). */
    stackIdTail?: (() => string | undefined) | undefined;
    stackIdOverride?: (() => string | undefined) | undefined;
  }
): Promise<string> {
  const override = stack.stackIdOverride?.();
  if (override !== undefined) return override;
  let tail: string;
  try {
    tail = stack.stackIdTail?.() ?? LEGACY_STACK_ID_TAIL;
  } catch (error) {
    throw error instanceof Error ? markNonRetryable(error) : error;
  }
  // Whole, name segment included: a stack migrated under another name keeps CloudFormation's.
  if (cfnStackIdTailOf(tail) !== undefined) return tail;
  const name =
    stack.resolveStackName === undefined ? stack.stackName : await stack.resolveStackName();
  const info = await getAccountInfo(resolver.resolverRegion);
  return `arn:${info.partition}:cloudformation:${canonicalizeRegion(info.region)}:${info.accountId}:stack/${name ?? 'UnknownStack'}/${tail}`;
}
