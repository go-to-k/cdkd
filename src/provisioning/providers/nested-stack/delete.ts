import type { NestedStackProvider } from '../nested-stack-provider.js';
import {
  pasteableCommand,
  plainOrDescribed,
  withheldTargetClause,
} from '../../../utils/pasteable-command.js';
import type { ResourceDeleteResult, DeleteContext } from '../../../types/resource.js';
import { runDestroyForStack } from '../../../cli/commands/destroy-runner.js';
import {
  accountArgs,
  refuseMalformedResourcesForDestroy,
  withheldAccountClause,
} from '../../../state/malformed-resources-bag.js';
import {
  withNestedStackContext,
  type NestedStackProviderContext,
} from '../../nested-stack-context.js';
// Import only from this leaf module; importing the builder from the provider/destroy-runner ring
// creates a cycle.
import { nestedStackChildFailureMessage } from '../../nested-stack-messages.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { displaySafe } from '../../../utils/display-safe.js';
import { resolvedParentStackNameOf, runAccountOf } from './shared.js';
import { resolvedChildStackName } from '../../../state/nested-stack-name.js';
import {
  refuseDetachingSource,
  refuseInertDetachedCopy,
} from '../../../deployment/retained-nested-child.js';

export async function deleteImpl(
  this: NestedStackProvider,
  logicalId: string,
  _physicalId: string,
  _resourceType: string,
  _properties?: Record<string, unknown>,
  deleteContext?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  const ctx = this.requireContext();
  const childStackName = this.deriveChildStackName(ctx.parentStackName, logicalId);
  const childRegion = ctx.parentRegion;

  // Relies on getState returning null only for NoSuchKey; swallowing other errors here would
  // orphan resources.
  const childStateData = await ctx.stateBackend.getState(childStackName, childRegion);
  if (!childStateData) {
    this.logger.debug(
      `Nested stack ${displaySafe(childStackName)} has no state — treating delete as idempotent success.`
    );
    return;
  }

  refuseDetachingSource(childStackName, childStateData.state);
  await refuseInertDetachedCopy(ctx.stateBackend, childStackName, childStateData.state);
  refuseMalformedResourcesForDestroy(
    childStateData.state,
    childStackName,
    childRegion,
    runAccountOf(ctx)
  );
  const resourceCount = Object.keys(childStateData.state.resources).length;
  this.logger.info(
    `Destroying nested stack ${displaySafe(childStackName)} (logicalId=${displaySafe(logicalId)}, ${resourceCount} resource(s))`
  );

  const childResolved = (): string | undefined => {
    const parentResolved = resolvedParentStackNameOf(ctx);
    return parentResolved === undefined
      ? undefined
      : resolvedChildStackName(parentResolved, logicalId, childStateData.state, childStackName);
  };
  const childCtx: NestedStackProviderContext = {
    ...ctx,
    parentStackName: childStackName,
    parentResolvedStackName: childResolved,
    parentRegion: childRegion,
    nestedTemplates: undefined,
    childUnaddressed: undefined,
  };

  const childNoEchoReresolver =
    deleteContext?.noEchoReresolver === undefined
      ? undefined
      : await deleteContext.noEchoReresolver.forNestedChild(
          logicalId,
          {
            properties: _properties,
            noEchoLeaves: deleteContext.recordedNoEchoLeaves,
            values: deleteContext.noEchoDeleteValues,
          },
          { recordName: childStackName, resolvedName: childResolved },
          (templatePath) => {
            const { template, grandchildTemplates } = this.readChildTemplate(templatePath);
            return { template, nestedTemplates: grandchildTemplates };
          },
          (properties) => this.extractParameters(properties)
        );

  const { exportIndexStore } = ctx;
  if (exportIndexStore === undefined) {
    throw new Error('Internal error: a nested stack cannot be deleted without the exports index.');
  }
  const childResult = await withNestedStackContext(childCtx, () =>
    runDestroyForStack(childStackName, childStateData.state, {
      stateBackend: ctx.stateBackend,
      lockManager: ctx.lockManager,
      providerRegistry: ctx.providerRegistry,
      baseAwsClients: ctx.awsClients,
      baseRegion: childRegion,
      ...(childStateData.divergentBodyRegion !== undefined && {
        divergentBodyRegion: childStateData.divergentBodyRegion,
      }),
      stateBucket: ctx.stateBucket,
      skipConfirmation: true,
      exportIndexStore,
      ...(ctx.destroyOptions?.profile && { profile: ctx.destroyOptions.profile }),
      ...(ctx.destroyOptions?.statePrefix !== undefined && {
        statePrefix: ctx.destroyOptions.statePrefix,
      }),
      ...(deleteContext?.removeProtection === true && { removeProtection: true }),
      ...(deleteContext?.resolveSecretDerivedPrincipals !== undefined && {
        resolveSecretDerivedPrincipals: {
          inheritedProducerRegions:
            deleteContext.resolveSecretDerivedPrincipals.importedProducerRegions,
          ...(deleteContext.resolveSecretDerivedPrincipals.producerRegionsIncomplete === true && {
            producerRegionsIncomplete: true,
          }),
        },
      }),
      ...(deleteContext?.stackDestroy === true && { stackDestroy: true }),
      ...(ctx.destroyOptions?.purgeStateHistory === true && { purgeStateHistory: true }),
      ...(childNoEchoReresolver !== undefined && { noEchoReresolver: childNoEchoReresolver }),
      ...((ctx.destroyOptions?.skipFinalSnapshot === true ||
        ctx.options?.skipFinalSnapshot === true) && { skipFinalSnapshot: true }),
      ...(ctx.destroyOptions?.resourceWarnAfterMs !== undefined && {
        resourceWarnAfterMs: ctx.destroyOptions.resourceWarnAfterMs,
      }),
      ...(ctx.destroyOptions?.resourceTimeoutMs !== undefined && {
        resourceTimeoutMs: ctx.destroyOptions.resourceTimeoutMs,
      }),
      ...(ctx.destroyOptions?.resourceWarnAfterByType && {
        resourceWarnAfterByType: ctx.destroyOptions.resourceWarnAfterByType,
      }),
      ...(ctx.destroyOptions?.resourceTimeoutByType && {
        resourceTimeoutByType: ctx.destroyOptions.resourceTimeoutByType,
      }),
    })
  );

  // If child state survives, a skipped or interrupted child must not report deleted. errorCount >
  // 0 must throw a non-retryable error.
  if (
    deleteContext?.stackDestroy === true &&
    ctx.childUnaddressed !== undefined &&
    (childResult.blockedCount > 0 || (childResult.heldChildTargets?.length ?? 0) > 0)
  ) {
    ctx.childUnaddressed.last = { deleteSkipped: 0, updatePartial: 0, holdsBlocked: true };
  }

  if (childResult.errorCount > 0) {
    const account = runAccountOf(ctx);
    const accountClause = withheldAccountClause(account, 'the command below prints').trimEnd();
    const inspect = pasteableCommand('cdkd state show', [
      { value: childStackName, hole: 'stack', opts: { plainIdent: true } },
      ...accountArgs(account),
    ]);
    const failure = new Error(
      nestedStackChildFailureMessage(
        plainOrDescribed(childStackName, 'stack name'),
        childResult.errorCount,
        childResult.skippedCount,
        childResult.interrupted,
        inspect.command,
        withheldTargetClause(inspect, 'stack', 'cdkd state show', "The child stack's name") +
          (accountClause === '' ? '' : ` ${accountClause}`)
      )
    );
    throw markNonRetryable(failure);
  }

  // Gate on the runner's own stateDeleted, so the parent row is never dropped while child state
  // survives.
  const orphanSkips = childResult.journaledOrphanSkips;
  if (deleteContext?.stackDestroy === true && childResult.stateDeleted && orphanSkips > 0) {
    const slot = ctx.childUnaddressed;
    if (slot) slot.last = { deleteSkipped: orphanSkips, updatePartial: 0 };
    return {
      outcome: 'deleted',
      leftInPlace:
        `nested stack ${plainOrDescribed(childStackName, 'stack name')} left ${orphanSkips} ` +
        `resource(s) a failed deploy created in AWS`,
    };
  }

  if (childResult.skippedCount > 0 || childResult.interrupted) {
    const causes: string[] = [];
    if (childResult.skippedCount > 0) {
      causes.push(`skipped ${childResult.skippedCount} resource(s)`);
    }
    if (childResult.interrupted) causes.push('was interrupted');
    return {
      outcome: 'skipped',
      reason: `nested stack ${plainOrDescribed(childStackName, 'stack name')} ${causes.join(' and ')}`,
      ...(childResult.retrySkippedCount > 0 && { retryNeedsDependencies: true as const }),
    };
  }
}
