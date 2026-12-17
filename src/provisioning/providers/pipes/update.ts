import type { PipesPipeProvider } from '../pipes-provider.js';
import { deployReplaceCommand } from '../../../utils/pasteable-command.js';
import {
  UpdatePipeCommand,
  TagResourceCommand,
  UntagResourceCommand,
  NotFoundException,
  type DescribePipeCommandOutput,
  type PipeEnrichmentParameters,
  type UpdatePipeCommandInput,
} from '@aws-sdk/client-pipes';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { assertRegionMatch } from '../../region-check.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { withRemovalDefaults } from '../../update-removal.js';
import { isUnusableKeyRefusal, withPipeKeptRemovals } from './removal-restore.js';
import { planTagDiff, tagMapAsList, tagPlanWarning } from '../../tag-list.js';
import { unchangedBehindSecretReference } from '../../secret-reference-immutable.js';
import {
  immutablePropertyChange,
  warnImmutablesKeptOnRevert,
  type ImmutableProperty,
} from '../../immutable-property-guard.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { isDriftRevert, revertReplacementRefusal } from '../../revert-no-replace.js';
import { createOnlySourceChanges } from './readback-params.js';
import {
  desiredTagMap,
  parameterMembersLeftInPlace,
  parameterMembersLeftInPlaceWarning,
  toSdkTargetParameters,
  toUpdateParameterBlock,
  toUpdateSourceParameters,
} from './shared.js';

/** The pipe properties fixed at creation (go-to-k/cdkd#8092). */
export const PIPE_IMMUTABLE_PROPERTIES: readonly ImmutableProperty[] = [
  { key: 'Name' },
  { key: 'Source' },
];

export async function update(
  this: PipesPipeProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  // go-to-k/cdkd#8115: a drift --revert baseline omitting Name / Source.
  return warnImmutablesKeptOnRevert(
    PIPE_IMMUTABLE_PROPERTIES,
    properties,
    previousProperties,
    context,
    { resourceType, logicalId, logger: this.logger, maskSecrets: context?.maskSecrets },
    () =>
      updatePipe.call(
        this,
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context
      )
  );
}

async function updatePipe(
  this: PipesPipeProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  // go-to-k/cdkd#8448: drift reports a create-only SourceParameters member
  // (the read returns it), but `toUpdateSourceParameters` drops it from the
  // update, so a revert of one refuses before any AWS call. A deploy's diff
  // replaces the pipe for such a change before this is called, and a
  // rollback replay is no revert.
  if (isDriftRevert(context)) {
    const createOnly = createOnlySourceChanges(
      properties['SourceParameters'],
      previousProperties['SourceParameters']
    );
    if (createOnly.length > 0) {
      throw revertReplacementRefusal(
        resourceType,
        logicalId,
        `${createOnly.join(', ')} ${createOnly.length === 1 ? 'is' : 'are'} create-only on a pipe`
      );
    }
  }
  const mask = maskerOrIdentity(context?.maskSecrets);
  assertRegionMatch(
    await this.getClient().config.region(),
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId,
    'pre-update'
  );
  // Name and Source are create-only: the diff replaces the pipe before this
  // is called. Refuse rather than send an UpdatePipe that would act on the
  // old pipe while the record claims the new values. A secret-derived value
  // is recorded as its `{{resolve:...}}` reference and handed here resolved,
  // which is no change (go-to-k/cdkd#4275): the Name is checked against the
  // physical id, which is the pipe's name.
  for (const spec of PIPE_IMMUTABLE_PROPERTIES) {
    const key = spec.key;
    const desiredValue = properties[key];
    const recordedValue = previousProperties[key];
    // go-to-k/cdkd#8092: a removed or newly declared Name moves it too (a
    // generated name is another pipe); only a change between two declared
    // values consults the secret reference.
    const moved = immutablePropertyChange(spec, properties, previousProperties, context);
    if (
      moved !== undefined &&
      (moved !== 'change' ||
        !(await unchangedBehindSecretReference({
          resourceType,
          key,
          desired: desiredValue,
          previous: recordedValue,
          ...(key === 'Name' ? { physicalName: physicalId } : {}),
          maskSecrets: context?.maskSecrets,
        })))
    ) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `${key} is create-only; re-run with ${deployReplaceCommand()} to recreate the pipe ` +
          `(--replace is a boolean flag and takes no resource id; it applies to every ` +
          `resource in the run whose in-place update is refused)`
      );
    }
  }
  // go-to-k/cdkd#7538: a removed KmsKeyIdentifier / LogConfiguration keeps
  // its live value, as CloudFormation does; `unsent` leaves it out of the diff.
  const { desired, unsent, restored } = withPipeKeptRemovals(
    withRemovalDefaults(
      this.removalDefaults,
      resourceType,
      properties,
      previousProperties,
      context
    ),
    previousProperties,
    context,
    (message) => this.logger.warn(mask(message)),
    logicalId
  );
  const changedFields = this.changedPipeFields(desired, previousProperties).filter(
    (key) => !unsent.has(key)
  );
  const desiredTags = desiredTagMap(desired['Tags'], logicalId, physicalId);
  this.logger.debug(mask(`Updating Pipe ${logicalId}: ${physicalId}`));

  // go-to-k/cdkd#6233: an unsettled TargetParameters reaches here with its
  // recorded value replaced by the live read, which omits it for a pipe at
  // rest in a failed state (`readUnsettled`), so what AWS holds may be
  // unknown: re-send it, clearing any InputTemplate the template does not
  // declare (a '' sent to a pipe holding none was measured accepted and inert).
  const targetUnknown = context?.unsettledProperties?.has('TargetParameters') === true;
  let settled: DescribePipeCommandOutput | undefined;
  try {
    if (changedFields.length > 0 || targetUnknown) {
      // go-to-k/cdkd#6233: a removed InputTemplate is sent as '' (UpdatePipe
      // keeps an omitted member); any other removed member is reported.
      const enrichmentParameters = toUpdateParameterBlock(
        desired['EnrichmentParameters'],
        previousProperties['EnrichmentParameters'],
        (value) => value as PipeEnrichmentParameters
      );
      const targetParameters = toUpdateParameterBlock(
        desired['TargetParameters'],
        targetUnknown ? { InputTemplate: '' } : previousProperties['TargetParameters'],
        toSdkTargetParameters
      );
      // go-to-k/cdkd#8448: an unsettled TargetParameters' previous side is the
      // live read (AWS's own members included), not a block any template
      // declared, so none of it was "removed from the template".
      const leftInPlace = (['EnrichmentParameters', 'TargetParameters'] as const).flatMap((block) =>
        parameterMembersLeftInPlace(
          block,
          desired[block],
          block === 'TargetParameters' && targetUnknown ? undefined : previousProperties[block]
        )
      );
      if (leftInPlace.length > 0) {
        this.logger.warn(
          parameterMembersLeftInPlaceWarning(
            logicalId,
            leftInPlace,
            context?.replayingState ? 'rollback' : 'deploy'
          )
        );
      }
      const input: UpdatePipeCommandInput = {
        Name: physicalId,
        RoleArn: desired['RoleArn'] as string,
        Target: desired['Target'] as string,
        ...(desired['Description'] !== undefined && {
          Description: desired['Description'] as string,
        }),
        ...(desired['DesiredState'] !== undefined && {
          DesiredState: desired['DesiredState'] as 'RUNNING' | 'STOPPED',
        }),
        ...(desired['Enrichment'] !== undefined && {
          Enrichment: desired['Enrichment'] as string,
        }),
        ...(enrichmentParameters !== undefined && { EnrichmentParameters: enrichmentParameters }),
        ...(targetParameters !== undefined && { TargetParameters: targetParameters }),
        ...(desired['LogConfiguration'] !== undefined && {
          LogConfiguration: this.logConfigurationOf(desired['LogConfiguration']),
        }),
        ...(desired['KmsKeyIdentifier'] !== undefined && {
          KmsKeyIdentifier: desired['KmsKeyIdentifier'] as string,
        }),
      };
      const sourceParameters = toUpdateSourceParameters(
        desired['SourceParameters'],
        previousProperties['SourceParameters']
      );
      if (sourceParameters !== undefined) input.SourceParameters = sourceParameters;
      // Every key the call changes, before it: the settle wait that follows
      // can fail with the change accepted.
      for (const key of changedFields) {
        context?.markUnsettled?.(key);
      }
      if (targetUnknown) context?.markUnsettled?.('TargetParameters');
      let accepted;
      try {
        accepted = await this.getClient().send(new UpdatePipeCommand(input));
      } catch (error) {
        // go-to-k/cdkd#7538: a restored reading naming a key now disabled or
        // pending deletion (a later deploy deleted it) is dropped; the live key stays.
        if (
          !restored.has('KmsKeyIdentifier') ||
          !isUnusableKeyRefusal(error, input.KmsKeyIdentifier)
        ) {
          throw error;
        }
        delete input.KmsKeyIdentifier;
        this.logger.warn(
          mask(
            safeMsg`Pipe ${logicalId}: AWS refused the recorded KmsKeyIdentifier ` +
              `(the key is disabled or pending deletion), so the live key stays. ` +
              `Declare KmsKeyIdentifier to set it.`
          )
        );
        accepted = await this.getClient().send(new UpdatePipeCommand(input));
      }
      settled = await this.waitForSettled(
        physicalId,
        logicalId,
        resourceType,
        'update',
        mask,
        accepted.LastModifiedTime
      );
    }

    const recordedPlan = planTagDiff(
      tagMapAsList(previousProperties['Tags']),
      tagMapAsList(desiredTags)
    );
    // go-to-k/cdkd#5487: unsettled Tags re-send every template tag (AWS may
    // lack the ones a failed update did not reach) and remove only the
    // recorded ones the template dropped.
    const plan =
      context?.unsettledProperties?.has('Tags') === true
        ? { ...recordedPlan, set: planTagDiff([], tagMapAsList(desiredTags)).set }
        : recordedPlan;
    const warning = tagPlanWarning(plan, resourceType, logicalId);
    if (warning) this.logger.warn(warning);
    if (plan.set.size > 0 || plan.remove.length > 0) {
      context?.markUnsettled?.('Tags');
      settled ??= await this.describe(physicalId);
      const arn = settled.Arn;
      if (!arn) {
        throw new Error('DescribePipe returned no Arn, which tagging needs');
      }
      if (plan.remove.length > 0) {
        await this.getClient().send(
          new UntagResourceCommand({ resourceArn: arn, tagKeys: plan.remove })
        );
      }
      if (plan.set.size > 0) {
        await this.getClient().send(
          new TagResourceCommand({ resourceArn: arn, tags: Object.fromEntries(plan.set) })
        );
      }
    }
    settled ??= await this.describe(physicalId);
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    if (error instanceof NotFoundException) {
      assertRegionMatch(
        await this.getClient().config.region(),
        context?.expectedRegion,
        resourceType,
        logicalId,
        physicalId
      );
    }
    const cause = error instanceof Error ? error : undefined;
    // AWS echoes resolved inputs into its text: masked like the settle
    // reason (`waitForSettled`).
    throw this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update Pipe ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
  return { physicalId, wasReplaced: false, attributes: this.attributesOf(settled) };
}
