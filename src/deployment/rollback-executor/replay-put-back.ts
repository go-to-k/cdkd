import type { ResourceProvider, ResourceUpdateResult } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { createSecretMasker, type RecordedSecretValues } from '../secret-redaction.js';
import { updatePartialReason } from '../update-outcome.js';
import type { RollbackExecutorContext } from './types.js';
import type { ObservedBaselineRefresh } from './replay-observed-refresh.js';
import { restoredObservedContext } from './restored-observed-context.js';
import { priorBaselineOf } from './prior-baseline.js';
import { updateWithRollbackRetry } from './replay-retry.js';

export { restoredObservedContext };

type UpdateContext = NonNullable<Parameters<ResourceProvider['update']>[5]>;

/** What lets the refresh put back what a revert left: nothing after a partial or replacing one. */
export function putBackAfter(
  reverted: ResourceUpdateResult | undefined,
  update: {
    provider: ResourceProvider;
    op: ObservedBaselineRefresh['op'];
    physicalId: string;
    /** The failed update's bag, resolved. */
    forwardProps: Record<string, unknown> | undefined;
    /** False for an update that failed: nothing proves the live value is what it wrote. */
    applied: boolean;
    restored: ResourceState;
    current: ResourceState;
    maskStackSecretNames: UpdateContext['maskStackSecretNames'];
    /** What the revert's own update was told and this one must be too. */
    shared: Pick<UpdateContext, 'inlinePolicyClaimed' | 'replayKeptProperties'>;
    ctx: Pick<
      RollbackExecutorContext,
      'region' | 'logger' | 'logOnlyNeedlesFor' | 'ccCreateHistory'
    >;
    isInterrupted: (() => boolean) | undefined;
    secrets: RecordedSecretValues;
    mask: (text: string) => string;
    inScope: ObservedBaselineRefresh['inScope'];
    /** Awaited before every attempt's send, as the revert's own (#9445). */
    beforeSend?: (() => Promise<void>) | undefined;
  }
): Pick<
  ObservedBaselineRefresh,
  'forwardProps' | 'applied' | 'priorBaseline' | 'resend' | 'isInterrupted'
> {
  const { provider, op, restored, current, ctx, secrets, mask, forwardProps } = update;
  const base = {
    forwardProps,
    applied: update.applied,
    priorBaseline: (record: ResourceState) => priorBaselineOf(record, op, ctx.ccCreateHistory),
  };
  if (
    !update.applied ||
    updatePartialReason(reverted) !== undefined ||
    reverted?.wasReplaced === true
  ) {
    return base;
  }
  return {
    ...base,
    isInterrupted: update.isInterrupted,
    resend: (desired, previous, markUnsettled) =>
      update.inScope(() =>
        updateWithRollbackRetry(
          provider,
          [
            op.logicalId,
            update.physicalId,
            op.resourceType,
            desired,
            previous,
            {
              maskSecrets: createSecretMasker(secrets),
              maskStackSecretNames: update.maskStackSecretNames,
              expectedRegion: ctx.region,
              markUnsettled,
              replayingState: true,
              ...restoredObservedContext(restored, current),
              recordedAttributes: current.attributes,
              recordedCreateOnlyDrops: current.acceptedCreateOnlyDrops,
              ...update.shared,
              typedPayloadLeaves: restored.typedPayloadLeaves,
              recordedCustomResourceStackId: current.customResourceStackId,
            },
          ],
          op.logicalId,
          ctx.logger,
          update.isInterrupted,
          secrets,
          mask,
          ctx.logOnlyNeedlesFor?.(op.logicalId),
          false,
          update.beforeSend
        )
      ),
  };
}
