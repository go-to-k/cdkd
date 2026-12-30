import type { StepFunctionsProvider } from '../stepfunctions-provider.js';
import {
  UpdateStateMachineCommand,
  DescribeStateMachineCommand,
  TagResourceCommand,
  UntagResourceCommand,
  type Tag,
} from '@aws-sdk/client-sfn';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { definedAttributes } from '../../attribute-map.js';
import { identityTimestamp } from '../../../deployment/recorded-identity-attributes.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { assertRegionMatch } from '../../region-check.js';
import { planTagDiff, tagPlanWarning, refuseMalformedDesiredTags } from '../../tag-list.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { stateMachineRevisionId } from './shared.js';
import { configToSend, withoutRestored } from './removal-restore.js';

export async function update(
  this: StepFunctionsProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating Step Functions state machine ${logicalId}: ${physicalId}`);
  assertRegionMatch(
    context?.expectedRegion ? await this.getClient().config.region() : undefined,
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId,
    'pre-update'
  );
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

  try {
    const definitionString = await this.buildDefinitionString(
      properties,
      maskerOrIdentity(context?.maskSecrets)
    );

    const replay =
      context?.replayingState === true
        ? {
            restoredObservedProperties: context.restoredObservedProperties,
            warn: (message: string): void => this.logger.warn(message),
            stateMachineArn: physicalId,
          }
        : undefined;
    const fromReadback = context?.desiredFromAwsReadback === true;
    const encryptionConfiguration = configToSend(
      'EncryptionConfiguration',
      properties,
      previousProperties,
      replay,
      fromReadback
    );
    const loggingConfiguration = configToSend(
      'LoggingConfiguration',
      properties,
      previousProperties,
      replay,
      fromReadback
    );
    const tracingConfiguration = configToSend(
      'TracingConfiguration',
      properties,
      previousProperties,
      replay,
      fromReadback
    );

    const configs = { encryptionConfiguration, loggingConfiguration, tracingConfiguration };
    const send = (sent: Partial<typeof configs>): Promise<unknown> =>
      this.getClient().send(
        new UpdateStateMachineCommand({
          stateMachineArn: physicalId,
          definition: definitionString,
          roleArn: properties['RoleArn'] as string | undefined,
          ...sent,
        })
      );
    try {
      await send(configs);
    } catch (error) {
      // A restored snapshot can name a since-removed log group or key, so retry without the
      // restored configs.
      const kept = withoutRestored(configs, properties, error, replay);
      if (kept === undefined) throw error;
      await send(kept);
    }

    this.logger.debug(`Updated Step Functions state machine ${physicalId}`);

    await this.applyTagDiff(
      physicalId,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags']
    );

    const describeResponse = await this.getClient().send(
      new DescribeStateMachineCommand({ stateMachineArn: physicalId })
    );

    return {
      physicalId,
      wasReplaced: false,
      attributes: {
        Arn: physicalId,
        Name: describeResponse.name,
        StateMachineRevisionId: stateMachineRevisionId(describeResponse),
        ...definedAttributes({ CreationDate: identityTimestamp(describeResponse.creationDate) }),
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update Step Functions state machine ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function applyTagDiff(
  this: StepFunctionsProvider,
  stateMachineArn: string,
  resourceType: string,
  logicalId: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown
): Promise<void> {
  const plan = planTagDiff(oldTagsRaw, newTagsRaw);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(tagWarning);
  }
  const tagsToAdd: Tag[] = [...plan.set].map(([k, v]) => ({ key: k, value: v }));
  const tagsToRemove = plan.remove;

  if (tagsToRemove.length > 0) {
    await this.getClient().send(
      new UntagResourceCommand({ resourceArn: stateMachineArn, tagKeys: tagsToRemove })
    );
    this.logger.debug(
      `Removed ${tagsToRemove.length} tag(s) from SFN state machine ${stateMachineArn}`
    );
  }
  if (tagsToAdd.length > 0) {
    await this.getClient().send(
      new TagResourceCommand({ resourceArn: stateMachineArn, tags: tagsToAdd })
    );
    this.logger.debug(
      `Added/updated ${tagsToAdd.length} tag(s) on SFN state machine ${stateMachineArn}`
    );
  }
}
