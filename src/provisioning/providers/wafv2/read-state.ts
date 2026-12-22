import type { WAFv2WebACLProvider } from '../wafv2-provider.js';
import {
  GetWebACLCommand,
  ListTagsForResourceCommand,
  WAFNonexistentItemException,
  type Scope,
} from '@aws-sdk/client-wafv2';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import type {
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { parseWebACLArn } from '../wafv2-arn.js';
import { toCfnDataProtectionConfig, toCfnRules, webAclAttributes } from './shared.js';

export async function readCurrentState(
  this: WAFv2WebACLProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const { id, name, scope } = parseWebACLArn(physicalId);
  if (!id || !name) return undefined;

  let webACL;
  try {
    const resp = await this.getClient().send(
      new GetWebACLCommand({ Id: id, Name: name, Scope: scope })
    );
    webACL = resp.WebACL;
  } catch (err) {
    if (err instanceof WAFNonexistentItemException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!webACL) return undefined;

  const result: Record<string, unknown> = {};
  if (webACL.Name !== undefined) result['Name'] = webACL.Name;
  result['Scope'] = scope;
  result['Description'] = webACL.Description ?? '';
  if (webACL.DefaultAction) {
    result['DefaultAction'] = webACL.DefaultAction as unknown as Record<string, unknown>;
  }
  result['Rules'] = toCfnRules(webACL.Rules ?? [], properties?.['Rules']);
  if (webACL.VisibilityConfig) {
    result['VisibilityConfig'] = webACL.VisibilityConfig as unknown as Record<string, unknown>;
  }
  result['CustomResponseBodies'] = (webACL.CustomResponseBodies ?? {}) as Record<string, unknown>;
  if (webACL.CaptchaConfig) {
    result['CaptchaConfig'] = webACL.CaptchaConfig as unknown as Record<string, unknown>;
  }
  if (webACL.ChallengeConfig) {
    result['ChallengeConfig'] = webACL.ChallengeConfig as unknown as Record<string, unknown>;
  }
  result['TokenDomains'] = webACL.TokenDomains ? [...webACL.TokenDomains] : [];
  if (webACL.AssociationConfig) {
    result['AssociationConfig'] = webACL.AssociationConfig as unknown as Record<string, unknown>;
  }
  // Emit only what AWS reports: an empty placeholder is not a valid value to send back on `drift
  // --revert`.
  if (webACL.DataProtectionConfig) {
    result['DataProtectionConfig'] = toCfnDataProtectionConfig(
      webACL.DataProtectionConfig as unknown as Record<string, unknown>,
      properties?.['DataProtectionConfig']
    );
  }
  if (webACL.OnSourceDDoSProtectionConfig) {
    result['OnSourceDDoSProtectionConfig'] =
      webACL.OnSourceDDoSProtectionConfig as unknown as Record<string, unknown>;
  }
  if (webACL.ApplicationConfig) {
    result['ApplicationConfig'] = webACL.ApplicationConfig as unknown as Record<string, unknown>;
  }
  if (webACL.MonetizationConfig) {
    result['MonetizationConfig'] = webACL.MonetizationConfig as unknown as Record<string, unknown>;
  }
  if (webACL.AnalyticsConfig) {
    result['AnalyticsConfig'] = webACL.AnalyticsConfig as unknown as Record<string, unknown>;
  }

  try {
    const tagsResp = await this.getClient().send(
      new ListTagsForResourceCommand({ ResourceARN: physicalId })
    );
    const tags = normalizeAwsTagsToCfn(tagsResp.TagInfoForResource?.TagList);
    result['Tags'] = tags;
  } catch (err) {
    if (!(err instanceof WAFNonexistentItemException)) throw err;
    this.logger.debug(
      `WAFv2 ListTagsForResource(${physicalId}) failed: ${describeAwsFailure(err).detail}`
    );
  }

  return result;
}

export async function importImpl(
  this: WAFv2WebACLProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    try {
      // CloudFormation's physical id is `name|id|scope`; cdkd's is the ARN.
      const compound = /^([^|]+)\|([^|]+)\|(REGIONAL|CLOUDFRONT)$/.exec(input.knownPhysicalId);
      const { id, name, scope } = compound
        ? { name: compound[1]!, id: compound[2]!, scope: compound[3] as Scope }
        : parseWebACLArn(input.knownPhysicalId);
      if (!id || !name) return null;
      const resp = await this.getClient().send(
        new GetWebACLCommand({ Id: id, Name: name, Scope: scope })
      );
      const arn = resp.WebACL?.ARN;
      if (!arn) return null;
      return {
        physicalId: arn,
        attributes: webAclAttributes(arn, resp.WebACL?.Id, resp.WebACL),
      };
    } catch (err) {
      if (err instanceof WAFNonexistentItemException) return null;
      throw err;
    }
  }

  // AWS rejects `aws:` tag writes, so an `aws:cdk:path` tag lookup can never match.
  return null;
}
