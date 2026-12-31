import type { PipesPipeProvider } from '../pipes-provider.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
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
  asRecord,
  desiredTagMap,
  parameterMembersLeftInPlace,
  parameterMembersLeftInPlaceWarning,
  sourceParameterUnreadWarning,
  toSdkTargetParameters,
  toUpdateParameterBlock,
  toUpdateSourceParameters,
  type SourceParameterRestore,
} from './shared.js';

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
  // toUpdateSourceParameters drops create-only members, so a drift revert of one must refuse.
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
  for (const spec of PIPE_IMMUTABLE_PROPERTIES) {
    const key = spec.key;
    const desiredValue = properties[key];
    const recordedValue = previousProperties[key];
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

  // The live read omits both for a failed pipe, so re-send them when unsettled.
  const targetUnknown = context?.unsettledProperties?.has('TargetParameters') === true;
  const sourceUnknown =
    context?.unsettledProperties?.has('SourceParameters') === true &&
    previousProperties['SourceParameters'] === undefined;
  let settled: DescribePipeCommandOutput | undefined;
  try {
    if (changedFields.length > 0 || targetUnknown || sourceUnknown) {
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
        previousProperties['SourceParameters'],
        sourceParameterRestore(
          context,
          sourceUnknown,
          (message) => this.logger.warn(message),
          logicalId
        )
      );
      if (sourceParameters !== undefined) input.SourceParameters = sourceParameters;
      // Mark before the call: the settle wait can fail after the change was accepted.
      for (const key of changedFields) {
        context?.markUnsettled?.(key);
      }
      if (targetUnknown) context?.markUnsettled?.('TargetParameters');
      if (sourceUnknown) context?.markUnsettled?.('SourceParameters');
      let accepted;
      try {
        accepted = await this.getClient().send(new UpdatePipeCommand(input));
      } catch (error) {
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
    // Unsettled Tags: re-send every template tag, but remove only recorded ones the template
    // dropped.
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

function sourceParameterRestore(
  context: UpdateContext | undefined,
  unknown: boolean,
  warn: (message: string) => void,
  logicalId: string
): SourceParameterRestore | undefined {
  if (isDriftRevert(context)) return { arm: 'restored', observed: undefined };
  const unread: SourceParameterRestore['unread'] = (name, outcome) =>
    warn(sourceParameterUnreadWarning(logicalId, name, outcome));
  if (context?.replayingState === true) {
    const observed = context.restoredObservedProperties?.['SourceParameters'];
    return { arm: 'restored', observed, unknown, unread };
  }
  if (context?.unsettledProperties?.has('SourceParameters') === true) {
    const observed = context.currentRecordObservedProperties?.['SourceParameters'];
    // Absent: the recorded template declared no SourceParameters.
    const recorded = context.unsettledRecordedValues?.['SourceParameters'];
    const filterUndeclared =
      asRecord(recorded)?.['FilterCriteria'] === undefined && !isRedactedRecordedValue(recorded);
    return { arm: 'unsettled', observed, unknown, filterUndeclared, unread };
  }
  return undefined;
}
