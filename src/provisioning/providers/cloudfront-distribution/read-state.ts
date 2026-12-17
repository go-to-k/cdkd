import type { CloudFrontDistributionProvider } from '../cloudfront-distribution-provider.js';
import {
  GetDistributionCommand,
  GetDistributionConfigCommand,
  ListTagsForResourceCommand,
  NoSuchDistribution,
  NoSuchResource,
  type DistributionConfig,
} from '@aws-sdk/client-cloudfront';
import { DISTRIBUTION_LIST_ORDER } from './shared.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { hasOwnKey } from '../../../utils/own-keys.js';
import {
  type ResourceImportInput,
  type ResourceImportResult,
  type ResourceNotFound,
  RESOURCE_NOT_FOUND,
} from '../../../types/resource.js';

/**
 * Read the AWS-current `DistributionConfig` for drift detection.
 *
 * Calls the read-only `GetDistributionConfigCommand` and inverts the
 * provider's own `convertToSdkFormat` (the CFn-shape → SDK-shape
 * `{ Quantity, Items }` mapping the create / update path applies) back
 * into the CloudFormation `DistributionConfig` shape that cdkd state
 * stores — so the drift comparator sees the same structure on both
 * the deploy-time observed snapshot and a later drift read.
 *
 * The comparator only descends into keys present in cdkd state (or the
 * union of state + AWS when an observed baseline exists), so this does
 * not need to surface every AWS-injected field; it returns the same
 * `DistributionConfig` / `Tags` keys the provider manages.
 *
 * `CallerReference`, which the read also returns, is cdkd's own create token
 * (`acquireIdempotencyToken`, issue #2079), not a CloudFormation member, so it
 * is left out (see `canonicalizeDriftProperties`).
 */
export async function readCurrentState(
  this: CloudFrontDistributionProvider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::CloudFront::Distribution') return undefined;

  let config: DistributionConfig | undefined;
  try {
    const response = await this.cloudFrontClient.send(
      new GetDistributionConfigCommand({ Id: physicalId })
    );
    config = response.DistributionConfig;
  } catch (error) {
    if (error instanceof NoSuchDistribution) return RESOURCE_NOT_FOUND;
    throw error;
  }
  if (!config) return undefined;

  const result: Record<string, unknown> = {
    DistributionConfig: this.convertToCfnFormat(config as unknown as Record<string, unknown>),
  };

  // Surface AWS-current tags so a console-side tag edit is detectable.
  // CloudFront tags live on the distribution's ARN, fetched separately
  // via ListTagsForResource. A distribution gone under the tag read
  // (`NoSuchDistribution` / `NoSuchResource`) omits `Tags`; any other failure
  // throws (go-to-k/cdkd#6759), so `cdkd drift` reports `readFailed` rather
  // than leaving the tags uncompared.
  try {
    const getResponse = await this.cloudFrontClient.send(
      new GetDistributionCommand({ Id: physicalId })
    );
    const arn = getResponse.Distribution?.ARN;
    if (arn) {
      const tagsResponse = await this.cloudFrontClient.send(
        new ListTagsForResourceCommand({ Resource: arn })
      );
      const items = tagsResponse.Tags?.Items ?? [];
      const cfnTags = items
        .filter((t) => typeof t.Key === 'string' && !t.Key.startsWith('aws:cdk:'))
        .map((t) => ({ Key: t.Key as string, Value: t.Value ?? '' }));
      if (cfnTags.length > 0) {
        result['Tags'] = cfnTags;
      }
    }
  } catch (error) {
    if (!(error instanceof NoSuchDistribution) && !(error instanceof NoSuchResource)) throw error;
    this.logger.debug(
      `Tag read for CloudFront Distribution ${physicalId} failed during drift read: ${describeAwsFailure(error).detail}`
    );
  }

  return result;
}

/**
 * go-to-k/cdkd#8448: drop `DistributionConfig.CallerReference` from both drift
 * sides. It is not a CloudFormation member (the schema's `DistributionConfig`
 * is closed without it), so no template sets it: cdkd mints its own at create
 * (`acquireIdempotencyToken`, issue #2079) and the deploy pre-flight refuses a
 * template carrying one (#7944). A record written before that refusal may
 * still hold the template's value, which would compare against a readback
 * that, in CloudFormation shape, has none. It is not declared drift-unknown:
 * the read returns it.
 *
 * `DistributionConfig.Logging.Bucket` is compared (go-to-k/cdkd#6854):
 * CloudFront returns it verbatim. `DistributionConfig.OriginGroups` is
 * compared too (issue #873): it passes through `convertToCfnFormat` untouched.
 */
export function canonicalizeDriftProperties(
  this: CloudFrontDistributionProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  return withoutCallerReference(resourceType, properties);
}

/**
 * go-to-k/cdkd#8448: the same drop for the proof after `update()`. It proves
 * nothing settled unread: `mergeUpdateConfig` never sends the bag's
 * `CallerReference`, it sends back the immutable one it reads from AWS.
 */
export function canonicalizeUnsettledProperties(
  this: CloudFrontDistributionProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  return withoutCallerReference(resourceType, properties);
}

/**
 * `properties` without `DistributionConfig.CallerReference`, a member
 * CloudFormation does not have (go-to-k/cdkd#8448). Non-mutating; the input by
 * identity when nothing applies.
 */
function withoutCallerReference(
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::CloudFront::Distribution') return properties;
  const config = properties['DistributionConfig'];
  if (
    typeof config !== 'object' ||
    config === null ||
    Array.isArray(config) ||
    !hasOwnKey(config, 'CallerReference')
  ) {
    return properties;
  }
  const { CallerReference: _dropped, ...rest } = config as Record<string, unknown>;
  return { ...properties, DistributionConfig: rest };
}

/**
 * The `unordered` rows of {@link DISTRIBUTION_LIST_ORDER} as drift paths, per
 * {@link ResourceProvider.getDriftUnorderedPaths}: element markers dropped
 * (the walk gives an element its list's path) and each claimed LEAF-ONLY
 * (`[]`), so an unordered list never reaches an ordered one inside its
 * elements (an origin group's `Members`).
 */
export function getDriftUnorderedPaths(
  this: CloudFrontDistributionProvider,
  resourceType: string
): string[] {
  if (resourceType !== 'AWS::CloudFront::Distribution') return [];
  return Object.entries(DISTRIBUTION_LIST_ORDER)
    .filter(([, row]) => row.order === 'unordered')
    .map(([path]) => `${path.replaceAll('[]', '')}[]`);
}

/**
 * Get resource attribute (for Fn::GetAtt resolution)
 */
export async function getAttribute(
  this: CloudFrontDistributionProvider,
  physicalId: string,
  _resourceType: string,
  attributeName: string
): Promise<unknown> {
  if (attributeName === 'Id' || attributeName === 'DistributionId') {
    return physicalId;
  }

  if (attributeName === 'DomainName') {
    const response = await this.cloudFrontClient.send(
      new GetDistributionCommand({ Id: physicalId })
    );
    return response.Distribution?.DomainName;
  }

  throw new Error(`Unsupported attribute: ${attributeName} for AWS::CloudFront::Distribution`);
}

/**
 * Adopt an existing CloudFront distribution into cdkd state.
 *
 * CloudFront distributions don't carry a template-supplied name
 * (physical id is the AWS-generated `E...` distribution id), so the
 * lookup is explicit-override only.
 */
export async function importImpl(
  this: CloudFrontDistributionProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    try {
      await this.cloudFrontClient.send(new GetDistributionCommand({ Id: input.knownPhysicalId }));
      return { physicalId: input.knownPhysicalId, attributes: {} };
    } catch (err) {
      if (err instanceof NoSuchDistribution) return null;
      throw err;
    }
  }

  // No `aws:cdk:path` tag walk: AWS rejects `aws:`-prefixed tag writes, so
  // that tag never exists on a real resource and the walk could not match
  // (issue #1134). Auto-mode import resolves ids from CloudFormation's
  // DescribeStackResources or the template's physical-name property; a
  // distribution reaching here needs an explicit `--resource` override.
  return null;
}
