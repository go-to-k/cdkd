import {
  PutParameterCommand,
  AddTagsToResourceCommand,
  RemoveTagsFromResourceCommand,
  type ParameterType,
} from '@aws-sdk/client-ssm';
import { displaySafe } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { planTagDiff, tagPlanWarning, tagMapAsList } from '../../tag-list.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import {
  SSMParameterProvider,
  SSM_CLEAR_POLICIES,
  ssmPoliciesParameter,
} from '../ssm-parameter-provider.js';

export async function update(
  this: SSMParameterProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const mask = maskerOrIdentity(context?.maskSecrets);
  const debug = (message: string): void => this.logger.debug(mask(message));
  debug(`Updating SSM parameter ${displaySafe(logicalId)}: ${displaySafe(mask(physicalId))}`);
  SSMParameterProvider.desiredSsmTags(properties['Tags'], resourceType, logicalId, physicalId);

  const type = (properties['Type'] as string | undefined) || 'String';
  const value = properties['Value'] as string | undefined;

  if (!value) {
    throw new ProvisioningError(
      `Value is required for SSM parameter ${displaySafe(logicalId)}`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  try {
    const putParams: import('@aws-sdk/client-ssm').PutParameterCommandInput = {
      Name: physicalId,
      Type: type as ParameterType,
      Value: value,
      Overwrite: true,
    };
    // `!== undefined`, not truthy: `''` placeholders must reach PutParameter so `drift --revert`
    // clears the value.
    if (properties['Description'] !== undefined) {
      putParams.Description = properties['Description'] as string;
    }
    if (properties['AllowedPattern'] !== undefined) {
      putParams.AllowedPattern = properties['AllowedPattern'] as string;
    }
    if (properties['Tier'] !== undefined) {
      putParams.Tier = properties['Tier'] as import('@aws-sdk/client-ssm').ParameterTier;
    }
    const policies = ssmPoliciesParameter(properties['Policies']);
    if (policies !== undefined) {
      putParams.Policies = policies;
    } else if (
      context?.desiredFromAwsReadback === true &&
      !['[]', undefined].includes(ssmPoliciesParameter(previousProperties['Policies'])) &&
      (context.declaredSetProperties?.has('Policies') === false ||
        context.declaredEmptyProperties?.has('Policies') === true)
    ) {
      // PutParameter keeps omitted policies; `[{}]` removes them. Only revert with it when the
      // template declares none either.
      putParams.Policies = SSM_CLEAR_POLICIES;
    }
    if (properties['DataType'] !== undefined) {
      putParams.DataType = properties['DataType'] as string;
    }

    await this.ssmClient.send(new PutParameterCommand(putParams));

    const plan = planTagDiff(
      tagMapAsList(previousProperties['Tags']),
      tagMapAsList(properties['Tags'])
    );
    const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
    if (tagWarning !== undefined) {
      this.logger.warn(mask(tagWarning));
    }
    const tagsToRemove = plan.remove.filter((k) => !k.startsWith('aws:'));
    const tagsToAdd = SSMParameterProvider.userTags(
      [...plan.set].map(([Key, Value]) => ({ Key, Value }))
    );
    if (tagsToRemove.length > 0) {
      await this.ssmClient.send(
        new RemoveTagsFromResourceCommand({
          ResourceType: 'Parameter',
          ResourceId: physicalId,
          TagKeys: tagsToRemove,
        })
      );
    }
    if (tagsToAdd.length > 0) {
      await this.ssmClient.send(
        new AddTagsToResourceCommand({
          ResourceType: 'Parameter',
          ResourceId: physicalId,
          Tags: tagsToAdd,
        })
      );
    }
    if (tagsToRemove.length > 0 || tagsToAdd.length > 0) {
      debug(`Updated tags for SSM parameter ${displaySafe(mask(physicalId))}`);
    }

    debug(`Successfully updated SSM parameter ${displaySafe(logicalId)}`);

    // An update's `attributes` REPLACE the recorded ones, so `Arn` must be re-reported.
    const arn = await this.buildParameterArn(physicalId, mask);

    return {
      physicalId,
      wasReplaced: false,
      attributes: {
        Type: type as ParameterType,
        Value: value,
        ...(arn !== undefined && { Arn: arn }),
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update SSM parameter ${displaySafe(logicalId)}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}
