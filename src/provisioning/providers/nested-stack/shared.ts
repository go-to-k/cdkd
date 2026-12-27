import { CHILD_RECORD_CHANGED_KEY } from '../../../state/nested-child-record.js';
import type { NestedStackProvider } from '../nested-stack-provider.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import {
  getCurrentNestedStackContext,
  type NestedStackProviderContext,
} from '../../nested-stack-context.js';
import { withoutSdkUnwiredProperties } from '../../property-coverage.js';
import { NESTED_RECORD_SEPARATOR } from '../../../state/nested-stack-name.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  carryRedactionMarks,
  markSameGenerationBag,
} from '../../../deployment/secret-redaction.js';

/**
 * Record-only key that makes an unchanged nested row update so the child retries pending deletes;
 * ':' cannot collide with a CFn property.
 */
export const PENDING_CHILD_DELETES_KEY = 'cdkd:PendingChildDeletes';

export const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

/**
 * Drop SDK-unwired keys before marking same-generation (a later narrowing loses the mark); never
 * pass a state record.
 */
export function recordWithChildLeftovers(
  properties: Record<string, unknown>,
  pendingChildDeletes: number,
  holdsUnsentWork: boolean
): Record<string, unknown> | undefined {
  if (pendingChildDeletes <= 0 && !holdsUnsentWork) return undefined;
  return markSameGenerationBag({
    ...withoutSdkUnwiredProperties(NESTED_STACK_TYPE, properties),
    ...(pendingChildDeletes > 0 && { [PENDING_CHILD_DELETES_KEY]: pendingChildDeletes }),
    ...(holdsUnsentWork && { [CHILD_RECORD_CHANGED_KEY]: 'unsettled' }),
  });
}

export function withPendingChildDeletesSettled(
  properties: Record<string, unknown> | undefined,
  settled: number
): Record<string, unknown> | undefined {
  if (properties === undefined || !Object.hasOwn(properties, PENDING_CHILD_DELETES_KEY)) {
    return undefined;
  }
  const pending: unknown = properties[PENDING_CHILD_DELETES_KEY];
  if (typeof pending !== 'number') return undefined;
  const { [PENDING_CHILD_DELETES_KEY]: _pending, ...rest } = properties;
  const left = pending - settled;
  return carryRedactionMarks(
    properties,
    left > 0 ? { ...rest, [PENDING_CHILD_DELETES_KEY]: left } : rest
  );
}

export function runAccountOf(ctx: NestedStackProviderContext): LockRecoveryContext {
  return {
    profile: ctx.destroyOptions?.profile,
    stateBucket: ctx.stateBucket,
    statePrefix: ctx.destroyOptions?.statePrefix,
  };
}

export function requireContext(this: NestedStackProvider): NestedStackProviderContext {
  const ctx = getCurrentNestedStackContext();
  if (!ctx) {
    throw markNonRetryable(
      new Error(
        'NestedStackProvider invoked outside withNestedStackContext() scope. ' +
          'The deploy / destroy CLI entry point must wrap its DeployEngine.deploy / ' +
          'runDestroyForStack call in withNestedStackContext(ctx, () => ...).'
      )
    );
  }
  return ctx;
}

export function requireDeployContext(
  this: NestedStackProvider,
  ctx: NestedStackProviderContext,
  op: 'create' | 'update'
): void {
  if (!ctx.nestedTemplates || !ctx.dagBuilder || !ctx.diffCalculator) {
    throw markNonRetryable(
      new Error(
        `NestedStackProvider.${op}: deploy-mode context fields (nestedTemplates / dagBuilder / diffCalculator) ` +
          `are missing. This usually means a destroy-mode entry point called into create/update by mistake.`
      )
    );
  }
}

export function deriveChildStackName(
  this: NestedStackProvider,
  parentStackName: string,
  nestedLogicalId: string
): string {
  return `${parentStackName}${NESTED_RECORD_SEPARATOR}${nestedLogicalId}`;
}

export { resolvedParentStackNameOf } from '../../../state/nested-stack-name.js';

/**
 * The region segment is load-bearing: the resolver reads it back to resolve the child's
 * {{resolve:...}} outputs.
 */
export function synthesizeArn(
  this: NestedStackProvider,
  accountId: string,
  childRegion: string,
  parentStackName: string,
  logicalId: string
): string {
  // Partition cdkd-local is deliberate, so misuse as a real AWS ARN fails loudly.
  return `arn:cdkd-local:${childRegion}:${accountId}:nested-stack/${parentStackName}/${logicalId}`;
}
