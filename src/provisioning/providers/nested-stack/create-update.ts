import type { NestedStackProvider } from '../nested-stack-provider.js';
import { plainOrDescribed } from '../../../utils/pasteable-command.js';
import type {
  ResourceCreateResult,
  ResourceUpdateResult,
  CreateContext,
  UpdateContext,
} from '../../../types/resource.js';
import { getCurrentProducerRegions } from '../../../deployment/producer-regions-scope.js';
import {
  getNestedRevertRun,
  revertNestedChildFromJournal,
} from '../../../deployment/nested-child-journal.js';
import type { NestedStackProviderContext } from '../../nested-stack-context.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { clearCreatedBeforeFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import {
  displayIdent,
  displaySafe,
  displayStackName,
  safeMsg,
} from '../../../utils/display-safe.js';
import { recordWithChildLeftovers } from './shared.js';
import { recordHoldsUnsentWork } from '../../../state/nested-child-record.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import {
  mayOpenDynamicReference,
  mentionsDynamicReferenceTo,
} from '../../../deployment/secret-redaction/recorded-secrecy.js';
import type { LockManager } from '../../../state/lock-manager.js';
import { readsParameterStore } from '../../../utils/parameter-types.js';
import { withKeptChildGuard } from './kept-child-create.js';

export function createPreflight(
  this: NestedStackProvider,
  logicalId: string,
  _resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): {
  ctx: NestedStackProviderContext;
  childTemplatePath: string;
  childParameters: Record<string, string>;
} {
  const ctx = this.requireContext();
  this.requireDeployContext(ctx, 'create');

  const childTemplatePath = ctx.nestedTemplates![logicalId];
  if (!childTemplatePath) {
    throw markNonRetryable(
      new Error(
        `Nested template file not found for AWS::CloudFormation::Stack ${displayIdent(logicalId)} ` +
          `under parent ${displayStackName(ctx.parentStackName)}: the resource has no ` +
          `Metadata['aws:asset:path']. If it is a cdk.NestedStack synthesized with asset metadata ` +
          `disabled (aws:cdk:enable-asset-metadata false, or cdk synth --no-asset-metadata), ` +
          `re-enable it. A nested stack with a remote TemplateURL (such as the one a CDK ` +
          `HostedRotation generates) is not supported.`
      )
    );
  }
  // Keep extractParameters call-free and file-free because refuseCreate mirrors it; checks that
  // read template files stay in create().
  const childParameters = this.extractParameters(properties);
  return { ctx, childTemplatePath, childParameters };
}

export async function create(
  this: NestedStackProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const { ctx, childTemplatePath, childParameters } = createPreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );
  this.refuseMalformedNestedTemplateTree(ctx, logicalId, childTemplatePath);

  const { template: childTemplate, grandchildTemplates } = this.readChildTemplate(
    childTemplatePath,
    ctx.assetRedirect
  );
  const childStackName = this.deriveChildStackName(ctx.parentStackName, logicalId);
  const childRegion = ctx.parentRegion;

  const resourceCount = Object.keys(childTemplate.Resources ?? {}).length;
  this.logger.info(
    `Deploying nested stack ${displaySafe(childStackName)} (logicalId=${displaySafe(logicalId)}, ${resourceCount} resource(s))`
  );

  // Child's region, not the parent's: the resolver reads this ARN segment back as the producer
  // region.
  const physicalId = this.synthesizeArn(ctx.accountId, childRegion, ctx.parentStackName, logicalId);
  const onStarted = context?.onNestedCreateStarted;
  const childCtx = withKeptChildGuard(
    ctx,
    logicalId,
    childStackName,
    context?.replayingState === true,
    'create',
    onStarted && (() => onStarted(physicalId))
  );
  let pendingChildDeletes: Awaited<ReturnType<NestedStackProvider['runChildDeploy']>>;
  try {
    pendingChildDeletes = await this.runChildDeploy(
      childCtx,
      logicalId,
      childStackName,
      childRegion,
      childTemplate,
      childParameters,
      grandchildTemplates,
      properties['Tags']
    );
  } catch (error) {
    clearCreatedBeforeFailure(error);
    throw error;
  } finally {
    context?.onNestedCreateEnded?.(childCtx.childHeldNothing());
  }

  try {
    const childOutputs = await this.readChildOutputsAsAttributes(ctx, childStackName, childRegion);
    const pendingRecord =
      context?.replayingState === true
        ? undefined
        : recordWithChildLeftovers(properties, pendingChildDeletes, childOutputs.holdsUnsentWork);

    return {
      physicalId,
      attributes: childOutputs.attributes,
      ...(childOutputs.noEchoAttributeNames.length > 0 && {
        noEchoAttributeNames: childOutputs.noEchoAttributeNames,
      }),
      secretNamedAttributeNames: childOutputs.secretNamedAttributeNames,
      ...(pendingRecord && { effectiveProperties: pendingRecord }),
    };
  } catch (error) {
    markCreatedBeforeFailure(error, logicalId, resourceType, physicalId);
    throw error;
  }
}

export async function update(
  this: NestedStackProvider,
  logicalId: string,
  physicalId: string,
  _resourceType: string,
  properties: Record<string, unknown>,
  _previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const ctx = this.requireContext();

  // Rollback revert must replay the child's journal (redeploying the current synth is a no-op);
  // keep it ahead of requireDeployContext.
  if (context?.replayingState === true) {
    return this.revertFromChildJournal(ctx, logicalId, physicalId);
  }

  this.requireDeployContext(ctx, 'update');

  const childTemplatePath = ctx.nestedTemplates![logicalId];
  if (!childTemplatePath) {
    throw markNonRetryable(
      new Error(
        `Nested template file not found for AWS::CloudFormation::Stack ${displayIdent(logicalId)} on update.`
      )
    );
  }
  this.refuseMalformedNestedTemplateTree(ctx, logicalId, childTemplatePath);

  const { template: childTemplate, grandchildTemplates } = this.readChildTemplate(
    childTemplatePath,
    ctx.assetRedirect
  );
  const childStackName = this.deriveChildStackName(ctx.parentStackName, logicalId);
  const childRegion = ctx.parentRegion;
  const childParameters = this.extractParameters(properties);

  const resourceCount = Object.keys(childTemplate.Resources ?? {}).length;
  this.logger.info(
    `Updating nested stack ${displaySafe(childStackName)} (logicalId=${displaySafe(logicalId)}, ${resourceCount} resource(s))`
  );

  const pendingChildDeletes = await this.runChildDeploy(
    withKeptChildGuard(ctx, logicalId, childStackName, false, 'update'),
    logicalId,
    childStackName,
    childRegion,
    childTemplate,
    childParameters,
    grandchildTemplates,
    properties['Tags']
  );
  const updatedOutputs = await this.readChildOutputsAsAttributes(ctx, childStackName, childRegion);
  const pendingRecord = recordWithChildLeftovers(
    properties,
    pendingChildDeletes,
    updatedOutputs.holdsUnsentWork
  );

  return {
    physicalId,
    wasReplaced: false,
    attributes: updatedOutputs.attributes,
    ...(updatedOutputs.noEchoAttributeNames.length > 0 && {
      noEchoAttributeNames: updatedOutputs.noEchoAttributeNames,
    }),
    secretNamedAttributeNames: updatedOutputs.secretNamedAttributeNames,
    ...(pendingRecord && { effectiveProperties: pendingRecord }),
  };
}

/** Whether planning the tree would read a secret, or a parameter the deploy may still write. */
function planReadsTooEarly(
  this: NestedStackProvider,
  ctx: NestedStackProviderContext,
  template: CloudFormationTemplate,
  nestedTemplates: Record<string, string>,
  changesAlongside: boolean
): boolean {
  if (mayOpenDynamicReference([template.Conditions, template.Parameters])) return true;
  const fromParameterStore =
    mentionsDynamicReferenceTo(JSON.stringify(template), 'ssm') ||
    Object.values(template.Parameters ?? {}).some(({ Type }) => readsParameterStore(Type));
  if (changesAlongside && fromParameterStore) return true;
  return Object.values(nestedTemplates).some((path) => {
    const below = this.readChildTemplate(path, ctx.assetRedirect);
    // The nested stack's own resources may write what one below it reads.
    return planReadsTooEarly.call(this, ctx, below.template, below.grandchildTemplates, true);
  });
}

/** For a plan, which reads the record once and writes nothing. */
function unlocked(lockManager: LockManager): LockManager {
  return Object.assign(Object.create(lockManager) as LockManager, {
    acquireLockWithRetry: () => Promise.resolve(),
    releaseLock: () => Promise.resolve(),
  });
}

/** The outputs an update to `properties` leaves at their published values. Changes nothing. */
export async function planOutputs(
  this: NestedStackProvider,
  logicalId: string,
  properties: Record<string, unknown>,
  /** The deploy changes something else too, which may write a parameter the nested stack reads. */
  changesAlongside: boolean
): Promise<ReadonlyMap<string, unknown> | undefined> {
  const ctx = this.requireContext();
  this.requireDeployContext(ctx, 'update');
  const childTemplatePath = ctx.nestedTemplates![logicalId];
  if (!childTemplatePath) return undefined;
  this.refuseMalformedNestedTemplateTree(ctx, logicalId, childTemplatePath);
  const { template, grandchildTemplates } = this.readChildTemplate(
    childTemplatePath,
    ctx.assetRedirect
  );
  if (planReadsTooEarly.call(this, ctx, template, grandchildTemplates, changesAlongside)) {
    return undefined;
  }
  let staying: ReadonlyMap<string, unknown> | undefined;
  await this.runChildDeploy(
    // The slot reports what a deploy left behind, and this one runs nothing.
    { ...ctx, childUnaddressed: undefined, lockManager: unlocked(ctx.lockManager) },
    logicalId,
    this.deriveChildStackName(ctx.parentStackName, logicalId),
    ctx.parentRegion,
    template,
    this.extractParameters(properties),
    grandchildTemplates,
    properties['Tags'],
    (planned) => {
      staying = planned;
    }
  );
  return staying;
}

/**
 * A missing run id is refused, never guessed: it could replay another run's changes over a live
 * child.
 */
export async function revertFromChildJournal(
  this: NestedStackProvider,
  ctx: NestedStackProviderContext,
  logicalId: string,
  physicalId: string
): Promise<ResourceUpdateResult> {
  const childStackName = this.deriveChildStackName(ctx.parentStackName, logicalId);
  const run = getNestedRevertRun();
  if (!run) {
    throw markNonRetryable(
      new Error(
        `Cannot revert nested stack ${displayStackName(childStackName)}: the revert was requested ` +
          `outside a rollback run, so there is no deploy run to select its journal segments by. ` +
          `The child was NOT reverted.`
      )
    );
  }
  this.logger.info(
    safeMsg`Reverting nested stack ${displaySafe(childStackName)} (logicalId=${displaySafe(logicalId)}) from its rollback journal`
  );
  const { warnings } = await revertNestedChildFromJournal({
    ctx,
    logicalId,
    childStackName,
    region: ctx.parentRegion,
    run,
    logger: this.logger,
    inheritedProducerRegions: getCurrentProducerRegions()?.(),
  });
  if (warnings > 0) {
    return {
      physicalId,
      wasReplaced: false,
      outcome: 'partial',
      reason: `nested stack ${plainOrDescribed(childStackName, 'stack name')} skipped ${warnings} operation(s) of its revert`,
    };
  }
  // The revert is done: a failed read must not report it failed, so it only runs the child again.
  const unsent = await ctx.stateBackend
    .getState(childStackName, ctx.parentRegion, { readOnly: true })
    .then((child) => recordHoldsUnsentWork(child?.state))
    .catch(() => true);
  return { physicalId, wasReplaced: false, ...(unsent && { childHoldsUnsentWork: true }) };
}
