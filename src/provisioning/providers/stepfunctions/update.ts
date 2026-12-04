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

/**
 * Update a Step Functions state machine
 */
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
  // go-to-k/cdkd#2613: a client in another region than the state record is not the one this
  // state machine was written through, so the update would not be addressed to the machine
  // the record names. Ahead of the definition build, whose `DefinitionS3Location` read goes
  // through the same region. Refuse before any call; the client's region is resolved only
  // when there is one to compare with.
  assertRegionMatch(
    context?.expectedRegion ? await this.getClient().config.region() : undefined,
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId,
    'pre-update'
  );
  // go-to-k/cdkd#3994: a malformed desired Tags is refused before any call.
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

  try {
    const definitionString = await this.buildDefinitionString(properties);

    // Translate every CFn-PascalCase nested object to the SDK's camelCase
    // shape (`shared.ts`). Each mapper folds the Class 2 empty placeholder
    // `readCurrentState` emits to `undefined`, so `cdkd drift --revert`
    // round-trips through `update()` as a no-op instead of sending a
    // structurally incomplete payload AWS rejects (`encryptionConfiguration`
    // requires `type`) or one that disables logging.
    //
    // A config the desired bag does NOT declare sends nothing (#7538):
    // `UpdateStateMachine` is patch-style, and CloudFormation keeps all three
    // live values when the template removes one (measured). Only a rollback
    // revert of a failed deploy that declared one sends the value AWS held
    // after the restored record's deploy (`removal-restore.ts`).
    const replay =
      context?.replayingState === true
        ? {
            restoredObservedProperties: context.restoredObservedProperties,
            warn: (message: string): void => this.logger.warn(message),
            stateMachineArn: physicalId,
          }
        : undefined;
    //
    // A template's logging block that declares other members but no `Level`
    // sends level OFF, as CloudFormation's update does (#7712); a
    // `drift --revert` readback keeps the placeholder fold.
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
      // A restored snapshot can name what the restored record's own deploy
      // removed (a log group, a key pending deletion): send the revert again
      // without the restored configs, which then keep the live value.
      const kept = withoutRestored(configs, properties, error, replay);
      if (kept === undefined) throw error;
      await send(kept);
    }

    this.logger.debug(`Updated Step Functions state machine ${physicalId}`);

    // Apply tag diff. SFN uses lowercase camelCase shape:
    // TagResource({ resourceArn, tags: [{ key, value }] }),
    // UntagResource({ resourceArn, tagKeys: [...] }).
    await this.applyTagDiff(
      physicalId,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags']
    );

    // Describe to get updated attributes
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
        // go-to-k/cdkd#6665: a record lacking one acquires it here.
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

/**
 * Apply a diff between old and new CFn-shape Tags arrays via SFN's
 * `TagResource` / `UntagResource` APIs. SFN uses lowercase camelCase
 * (`{ key, value }`) for tags. Both sides are read through `planTagDiff`
 * (go-to-k/cdkd#3994): an unreadable record untags nothing.
 */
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
