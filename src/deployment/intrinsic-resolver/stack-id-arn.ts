import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { LEGACY_STACK_ID_TAIL } from '../../state/stack-id-tail.js';
import { markNonRetryable } from '../retryable-errors.js';
import { getAccountInfo } from './account-drain.js';

/**
 * This stack's `AWS::StackId`: the ONE builder `Ref: AWS::StackId` and a
 * custom resource's request `StackId` (go-to-k/cdkd#7400) share, so the two
 * cannot name the same stack differently.
 *
 * go-to-k/cdkd#6705: a stack with a CloudFormation signal receiver answers
 * that stack's real ARN. Otherwise the ARN is synthetic, with the partition
 * derived from the real account info (the same defect class as
 * `getAccountInfo`'s own field) and the region folded (issue #1850). The tail
 * is a UUID derived from the stack's instance id on a stack first written
 * with schema v16+, as CloudFormation's is a per-stack UUID, and `cdkd` on
 * every older record (go-to-k/cdkd#6170).
 *
 * REJECTS (`AccountIdUnavailableError`) when STS cannot name the account
 * (issue #1730). A refusal over a damaged record (a marker without a
 * well-formed id) cannot change on a retry (#1889), so it is marked
 * non-retryable.
 *
 * Takes the RESOLVER, not its region: `resolverRegion` is read only inside the
 * resolver family, where every comparison of it is fenced (issue #2209).
 */
export async function stackIdArn(
  resolver: { readonly resolverRegion: string },
  stack: {
    stackName?: string | undefined;
    stackIdTail?: (() => string | undefined) | undefined;
    stackIdOverride?: (() => string | undefined) | undefined;
  }
): Promise<string> {
  const override = stack.stackIdOverride?.();
  if (override !== undefined) return override;
  const info = await getAccountInfo(resolver.resolverRegion);
  let tail: string;
  try {
    tail = stack.stackIdTail?.() ?? LEGACY_STACK_ID_TAIL;
  } catch (error) {
    throw error instanceof Error ? markNonRetryable(error) : error;
  }
  return `arn:${info.partition}:cloudformation:${canonicalizeRegion(info.region)}:${info.accountId}:stack/${stack.stackName ?? 'UnknownStack'}/${tail}`;
}
