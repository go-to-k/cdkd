import type { WAFv2WebACLProvider } from '../wafv2-provider.js';
import {
  CreateWebACLCommand,
  GetWebACLCommand,
  type Tag,
  type DefaultAction,
  type VisibilityConfig,
  type Scope,
  type CaptchaConfig,
  type ChallengeConfig,
  type AssociationConfig,
  type DataProtectionConfig,
  type OnSourceDDoSProtectionConfig,
  type ApplicationConfig,
  type MonetizationConfig,
  type AnalyticsConfig,
  type WebACL,
} from '@aws-sdk/client-wafv2';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { replayWarn, requireConfigString } from '../../config-shape.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { generatedNameFor } from '../../resource-name.js';
import { refuseMalformedDesiredTags, type CfnTagEntry } from '../../tag-list.js';
import type { ResourceCreateResult, CreateContext } from '../../../types/resource.js';
import {
  customResponseBodiesForWire,
  sanitizeDescription,
  toSdkRules,
  webAclAttributes,
} from './shared.js';

/**
 * `create()`'s pre-flight: every check it makes on the bag before any AWS
 * call, and the values the create then sends. It makes no call, so a
 * destroy-then-create replacement runs it BEFORE deleting the old WebACL
 * (`refuseCreate`, go-to-k/cdkd#7627).
 */
export function createPreflight(
  this: WAFv2WebACLProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): { desiredTags: CfnTagEntry[]; name: string; scope: Scope } {
  // go-to-k/cdkd#3994: a malformed Tags is refused before any call.
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);

  const name =
    (properties['Name'] as string | undefined) || generatedNameFor('AWS::WAFv2::WebACL', logicalId);
  // `replayWarn`: the rollback executor's reverse-replacement arm revives
  // the OLD resource from `previousState.properties`, which the user cannot
  // edit from the template — a hard refusal there would leave the resource
  // unrestorable (issue #1544). Template-path creates keep the refusal.
  const scope = requireConfigString(
    properties['Scope'],
    'REGIONAL',
    'AWS::WAFv2::WebACL Scope',
    replayWarn(this.logger, context)
  ) as Scope;
  return { desiredTags, name, scope };
}

/**
 * Create a WAFv2 WebACL
 */
export async function create(
  this: WAFv2WebACLProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating WAFv2 WebACL ${logicalId}`);
  const { desiredTags, name, scope } = createPreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  try {
    // Build tags
    const tags: Tag[] = desiredTags.map((tag) => ({ Key: tag.Key, Value: tag.Value }));

    const response = await this.getCreateClient().send(
      new CreateWebACLCommand({
        Name: name,
        Scope: scope,
        DefaultAction: properties['DefaultAction'] as DefaultAction,
        Description: sanitizeDescription(properties['Description']),
        Rules: toSdkRules(properties['Rules']),
        VisibilityConfig: properties['VisibilityConfig'] as VisibilityConfig,
        ...(tags.length > 0 && { Tags: tags }),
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
        ApplicationConfig: properties['ApplicationConfig'] as ApplicationConfig | undefined,
        MonetizationConfig: properties['MonetizationConfig'] as MonetizationConfig | undefined,
        AnalyticsConfig: properties['AnalyticsConfig'] as AnalyticsConfig | undefined,
      })
    );

    const summary = response.Summary;
    if (!summary?.ARN || !summary?.Id) {
      throw new Error('CreateWebACL did not return Summary with ARN and Id');
    }

    this.logger.debug(`Successfully created WAFv2 WebACL ${logicalId}: ${summary.ARN}`);

    // `LabelNamespace` is not a `WebACLSummary` member, so the value read
    // off the summary here before was always absent (issue #3627): read it
    // from `GetWebACL`. The web ACL exists by now, so a failed read omits
    // the attribute rather than failing the create; the #1852 heal fills it.
    // go-to-k/cdkd#6242: the same read supplies `Capacity`.
    let webAcl: WebACL | undefined;
    try {
      webAcl = (
        await this.getClient().send(
          new GetWebACLCommand({ Id: summary.Id, Name: name, Scope: scope })
        )
      ).WebACL;
    } catch (readError) {
      this.logger.debug(
        `Could not read back ${logicalId} after create (LabelNamespace / Capacity omitted): ${describeAwsFailure(readError).detail}`
      );
    }

    return {
      physicalId: summary.ARN,
      attributes: webAclAttributes(summary.ARN, summary.Id, webAcl),
    };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create WAFv2 WebACL ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}
