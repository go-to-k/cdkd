import type { WAFv2WebACLProvider } from '../wafv2-provider.js';
import {
  UpdateWebACLCommand,
  GetWebACLCommand,
  TagResourceCommand,
  UntagResourceCommand,
  type Tag,
  type DefaultAction,
  type VisibilityConfig,
  type CaptchaConfig,
  type ChallengeConfig,
  type AssociationConfig,
  type DataProtectionConfig,
  type OnSourceDDoSProtectionConfig,
  type MonetizationConfig,
  type AnalyticsConfig,
  type WebACL,
} from '@aws-sdk/client-wafv2';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch } from '../../region-check.js';
import { planTagDiff, tagPlanWarning, refuseMalformedDesiredTags } from '../../tag-list.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { parseWebACLArn } from '../wafv2-arn.js';
import {
  customResponseBodiesForWire,
  sanitizeDescription,
  applicationConfigForUpdate,
  toSdkRules,
  webAclAttributes,
} from './shared.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';

export async function update(
  this: WAFv2WebACLProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating WAFv2 WebACL ${logicalId}: ${physicalId}`);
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
    const { id, name, scope } = parseWebACLArn(physicalId);

    const getResponse = await this.getClient().send(
      new GetWebACLCommand({
        Name: name,
        Scope: scope,
        Id: id,
      })
    );

    const lockToken = getResponse.LockToken;
    if (!lockToken) {
      throw new Error('GetWebACL did not return LockToken');
    }

    await this.getClient().send(
      new UpdateWebACLCommand({
        Name: name,
        Scope: scope,
        Id: id,
        LockToken: lockToken,
        DefaultAction: properties['DefaultAction'] as DefaultAction,
        Description: sanitizeDescription(properties['Description']),
        Rules: toSdkRules(properties['Rules']),
        VisibilityConfig: properties['VisibilityConfig'] as VisibilityConfig,
        CustomResponseBodies: customResponseBodiesForWire(properties['CustomResponseBodies']),
        CaptchaConfig: properties['CaptchaConfig'] as CaptchaConfig | undefined,
        ChallengeConfig: properties['ChallengeConfig'] as ChallengeConfig | undefined,
        TokenDomains: properties['TokenDomains'] as string[] | undefined,
        AssociationConfig: properties['AssociationConfig'] as AssociationConfig | undefined,
        DataProtectionConfig: properties['DataProtectionConfig'] as
          | DataProtectionConfig
          | undefined,
        OnSourceDDoSProtectionConfig: properties['OnSourceDDoSProtectionConfig'] as
          | OnSourceDDoSProtectionConfig
          | undefined,
        ApplicationConfig: applicationConfigForUpdate(
          properties['ApplicationConfig'],
          previousProperties['ApplicationConfig']
        ),
        MonetizationConfig: properties['MonetizationConfig'] as MonetizationConfig | undefined,
        // Unlike ApplicationConfig, an omitted AnalyticsConfig is not kept: AWS resets it to the
        // scope's default.
        AnalyticsConfig: properties['AnalyticsConfig'] as AnalyticsConfig | undefined,
      })
    );

    await this.applyTagDiff(
      physicalId,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags']
    );

    this.logger.debug(`Successfully updated WAFv2 WebACL ${logicalId}`);

    // Read `Capacity` after the update: live rules may have drifted, so the pre-update value can
    // be stale.
    let webAcl: Pick<WebACL, 'LabelNamespace' | 'Capacity'> | undefined;
    try {
      webAcl = (
        await this.getClient().send(new GetWebACLCommand({ Name: name, Scope: scope, Id: id }))
      ).WebACL;
    } catch (readError) {
      this.logger.debug(
        safeMsg`Could not read back ${logicalId} after update (Capacity omitted): ${describeAwsFailure(readError).detail}`
      );
      webAcl = { LabelNamespace: getResponse.WebACL?.LabelNamespace };
    }

    return {
      physicalId,
      wasReplaced: false,
      attributes: webAclAttributes(physicalId, id, webAcl),
    };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update WAFv2 WebACL ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function applyTagDiff(
  this: WAFv2WebACLProvider,
  arn: string,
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
  const tagsToAdd: Tag[] = [...plan.set].map(([Key, Value]) => ({ Key, Value }));
  const tagsToRemove = plan.remove;

  if (tagsToRemove.length > 0) {
    await this.getClient().send(
      new UntagResourceCommand({ ResourceARN: arn, TagKeys: tagsToRemove })
    );
    this.logger.debug(`Removed ${tagsToRemove.length} tag(s) from WAFv2 WebACL ${arn}`);
  }
  if (tagsToAdd.length > 0) {
    await this.getClient().send(new TagResourceCommand({ ResourceARN: arn, Tags: tagsToAdd }));
    this.logger.debug(`Added/updated ${tagsToAdd.length} tag(s) on WAFv2 WebACL ${arn}`);
  }
}
