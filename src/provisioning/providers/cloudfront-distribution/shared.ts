import { isPlainImportValue, VALUE_NOT_SHOWN } from '../../import-helpers.js';

/**
 * A distribution id as the lines naming `--resource-timeout`, `--full-wait`
 * or an `aws` command print it: itself when plain, described otherwise
 * (go-to-k/cdkd#4295). It is the `state.json` physical id, which nothing
 * validates, and printed raw beside a pasteable flag its `$( )` ran.
 */
export function shownId(id: string): string {
  return isPlainImportValue(id) ? id : VALUE_NOT_SHOWN;
}

/**
 * Top-level `DistributionConfig` fields that are a BARE ARRAY in the CFn
 * template but a `{ Quantity, Items }` wrapper in the SDK shape — so
 * `convertToSdkFormat` wraps them and `convertToCfnFormat` unwraps them.
 *
 * `OriginGroups` is deliberately NOT here (issue #873): unlike `Origins` /
 * `CacheBehaviors` / `Aliases` / `CustomErrorResponses` (bare lists in CFn), the
 * CFn `DistributionConfig.OriginGroups` property is ITSELF a `{ Quantity, Items }`
 * object, and so are its nested `Members` and `FailoverCriteria.StatusCodes`.
 * CDK synthesizes that full `{ Quantity, Items }` shape and `GetDistributionConfig`
 * returns the same, so OriginGroups must pass through UNTOUCHED in both
 * directions — unwrapping it (it was incorrectly listed here before) turned the
 * read-back OriginGroups into a bare array that no longer matched the template's
 * `{ Quantity, Items }`, firing phantom drift.
 */
export const QUANTITY_ITEM_FIELDS = [
  'Origins',
  'CacheBehaviors',
  'CustomErrorResponses',
  'Aliases',
];

/**
 * A CloudFront exception class that says a referenced entity is missing
 * (`EntityNotFound`, `NoSuch*`, `TrustedKeyGroupDoesNotExist`, ...), checked
 * against `UpdateDistributionCommand`'s `@throws` (go-to-k/cdkd#5222).
 */
export const DEPENDENCY_MISSING_CLASS = /NotFound|^NoSuch|DoesNotExist/;

/**
 * `ViewerCertificate` members whose ACRONYM CASING differs between the CFn
 * resource schema and the CloudFront API (issue #1370). The CFn template
 * carries the left-hand spelling; the SDK model only knows the right-hand
 * one, so an unrenamed key silently never reaches AWS — a custom-domain
 * distribution then fails to create ("Your ViewerCertificate is missing one
 * of ACMCertificateArn, IAMCertificateId, or CloudFrontDefaultCertificate").
 */
export const VIEWER_CERTIFICATE_CFN_TO_SDK: Record<string, string> = {
  AcmCertificateArn: 'ACMCertificateArn',
  SslSupportMethod: 'SSLSupportMethod',
  IamCertificateId: 'IAMCertificateId',
};

/**
 * Top-level `DistributionConfig` members with the same CFn-vs-SDK casing
 * divergence (issue #1370): the template's `IPV6Enabled` is `IsIPV6Enabled`
 * in the SDK model, so it was silently dropped (IPv6 ended up disabled).
 */
export const TOP_LEVEL_CFN_TO_SDK: Record<string, string> = {
  IPV6Enabled: 'IsIPV6Enabled',
};

/**
 * CloudFormation defaults applied when a top-level `DistributionConfig`
 * member present in the PREVIOUS template is REMOVED from the new one
 * (issue #1371). `UpdateDistribution` is a read-modify-write API taking the
 * complete config, so the update path merges the template over the live
 * config — but a member the user deleted from the template must reset to
 * its CloudFormation default (CFn semantics), not silently keep its live
 * value. Values are in SDK shape.
 *
 * Sources: the AWS::CloudFront::Distribution registry schema `default`
 * annotations (Comment / DefaultRootObject / HttpVersion / PriceClass /
 * Restrictions / ViewerCertificate / WebACLId — verified via
 * `cloudformation:DescribeType`, 2026-08-09); list members reset to the
 * empty `{ Quantity: 0, Items: [] }` wrapper (removing a list property
 * means "no items"); `Logging` to the API's documented off shape. Removed
 * members with NO entry here (e.g. `IsIPV6Enabled` / `Staging` — no
 * schema-documented default) keep their live value with a warning: a
 * visible conservative choice, never a silent guess.
 */
export const REMOVAL_RESET_DEFAULTS: Record<string, unknown> = {
  Aliases: { Quantity: 0, Items: [] },
  CacheBehaviors: { Quantity: 0, Items: [] },
  Comment: '',
  CustomErrorResponses: { Quantity: 0, Items: [] },
  DefaultRootObject: '',
  HttpVersion: 'http1.1',
  Logging: { Enabled: false, IncludeCookies: false, Bucket: '', Prefix: '' },
  OriginGroups: { Quantity: 0, Items: [] },
  PriceClass: 'PriceClass_All',
  Restrictions: { GeoRestriction: { RestrictionType: 'none', Quantity: 0, Items: [] } },
  // `MinimumProtocolVersion` too: UpdateDistribution refuses a ViewerCertificate
  // without it ("You must specify MinimumProtocolVersion", go-to-k/cdkd#7741),
  // and CloudFront records TLSv1 for the default certificate.
  ViewerCertificate: { CloudFrontDefaultCertificate: true, MinimumProtocolVersion: 'TLSv1' },
  WebACLId: '',
};

/**
 * The CloudFormation defaults of the legacy cache settings a behavior without
 * a `CachePolicyId` must carry (registry schema `default`s, and what
 * CloudFormation recorded for an omitted one, measured us-east-1, 2026-12-05,
 * go-to-k/cdkd#7741).
 */
export const LEGACY_TTL_DEFAULTS = { MinTTL: 0, DefaultTTL: 86400, MaxTTL: 31536000 } as const;

/** CloudFormation's `CustomErrorResponse.ErrorCachingMinTTL` default (go-to-k/cdkd#7741). */
export const CFN_DEFAULT_ERROR_CACHING_MIN_TTL = 300;

/**
 * Nested fields inside each CacheBehavior / DefaultCacheBehavior that use
 * the Quantity + Items pattern.
 */
export const CACHE_BEHAVIOR_QUANTITY_FIELDS = [
  'AllowedMethods',
  'CachedMethods',
  'LambdaFunctionAssociations',
  'FunctionAssociations',
  'ForwardedValues.Headers',
  'ForwardedValues.QueryStringCacheKeys',
  'ForwardedValues.Cookies.WhitelistedNames',
  'TrustedSigners',
  'TrustedKeyGroups',
];

/**
 * The cache-behavior wrappers whose SDK shape carries a derived `Enabled`
 * beside `{ Quantity, Items }` (issue #5393).
 */
export const TRUSTED_SIGNER_FIELDS = ['TrustedSigners', 'TrustedKeyGroups'] as const;

/**
 * The order of every list in a distribution's `DistributionConfig`, keyed by
 * the registry schema's spelling (`[]` marks an element).
 * `cloudfront-distribution-list-order-7761.test.ts` fails on a list the schema has
 * and this table does not classify, so a new list is decided, not left
 * positional by default.
 *
 * CloudFront keys most of its lists by a member it refuses to repeat (a
 * header name, an error code, an event type, an origin id) or holds a set, and
 * returns many of them in an order of its own (go-to-k/cdkd#7761, eight
 * `GetDistributionConfig` reads of one distribution, us-east-1, 2026-12-05):
 * `OriginCustomHeaders` and `GeoRestriction.Locations` in a varying order;
 * `AllowedMethods` / `CachedMethods`, `OriginSSLProtocols`,
 * `ForwardedValues.Headers` / `QueryStringCacheKeys` and
 * `CustomErrorResponses` in a fixed order other than the one sent. A
 * positional compare then reports phantom drift `--revert` cannot settle.
 * Comparing a set as a set hides no change: an element added, removed or
 * changed still differs.
 *
 * `ordered` is a list CloudFront ACTS on in order, which stays positional:
 * `CacheBehaviors` (path patterns match in list order) and an origin group's
 * `Members` (the first is the primary).
 */
export const DISTRIBUTION_LIST_ORDER: Readonly<
  Record<string, { readonly order: 'unordered' | 'ordered'; readonly why: string }>
> = {
  'DistributionConfig.Aliases': { order: 'unordered', why: 'a set of CNAMEs' },
  'DistributionConfig.CNAMEs': { order: 'unordered', why: 'a set of CNAMEs (legacy)' },
  'DistributionConfig.CacheBehaviors': {
    order: 'ordered',
    why: 'path patterns are evaluated in list order',
  },
  'DistributionConfig.CacheBehaviors[].AllowedMethods': {
    order: 'unordered',
    why: 'a set of methods',
  },
  'DistributionConfig.CacheBehaviors[].CachedMethods': {
    order: 'unordered',
    why: 'a set of methods',
  },
  'DistributionConfig.CacheBehaviors[].ForwardedValues.Cookies.WhitelistedNames': {
    order: 'unordered',
    why: 'a set of cookie names',
  },
  'DistributionConfig.CacheBehaviors[].ForwardedValues.Headers': {
    order: 'unordered',
    why: 'a set of header names',
  },
  'DistributionConfig.CacheBehaviors[].ForwardedValues.QueryStringCacheKeys': {
    order: 'unordered',
    why: 'a set of query string names',
  },
  'DistributionConfig.CacheBehaviors[].FunctionAssociations': {
    order: 'unordered',
    why: 'keyed by EventType, one per event',
  },
  'DistributionConfig.CacheBehaviors[].LambdaFunctionAssociations': {
    order: 'unordered',
    why: 'keyed by EventType, one per event',
  },
  'DistributionConfig.CacheBehaviors[].TrustedKeyGroups': {
    order: 'unordered',
    why: 'a set of key group ids',
  },
  'DistributionConfig.CacheBehaviors[].TrustedSigners': {
    order: 'unordered',
    why: 'a set of account ids',
  },
  'DistributionConfig.CustomErrorResponses': {
    order: 'unordered',
    why: 'keyed by ErrorCode, one per code',
  },
  'DistributionConfig.CustomOrigin.OriginSSLProtocols': {
    order: 'unordered',
    why: 'a set of protocols (legacy)',
  },
  'DistributionConfig.DefaultCacheBehavior.AllowedMethods': {
    order: 'unordered',
    why: 'a set of methods',
  },
  'DistributionConfig.DefaultCacheBehavior.CachedMethods': {
    order: 'unordered',
    why: 'a set of methods',
  },
  'DistributionConfig.DefaultCacheBehavior.ForwardedValues.Cookies.WhitelistedNames': {
    order: 'unordered',
    why: 'a set of cookie names',
  },
  'DistributionConfig.DefaultCacheBehavior.ForwardedValues.Headers': {
    order: 'unordered',
    why: 'a set of header names',
  },
  'DistributionConfig.DefaultCacheBehavior.ForwardedValues.QueryStringCacheKeys': {
    order: 'unordered',
    why: 'a set of query string names',
  },
  'DistributionConfig.DefaultCacheBehavior.FunctionAssociations': {
    order: 'unordered',
    why: 'keyed by EventType, one per event',
  },
  'DistributionConfig.DefaultCacheBehavior.LambdaFunctionAssociations': {
    order: 'unordered',
    why: 'keyed by EventType, one per event',
  },
  'DistributionConfig.DefaultCacheBehavior.TrustedKeyGroups': {
    order: 'unordered',
    why: 'a set of key group ids',
  },
  'DistributionConfig.DefaultCacheBehavior.TrustedSigners': {
    order: 'unordered',
    why: 'a set of account ids',
  },
  'DistributionConfig.OriginGroups.Items': { order: 'unordered', why: 'keyed by Id' },
  'DistributionConfig.OriginGroups.Items[].FailoverCriteria.StatusCodes.Items': {
    order: 'unordered',
    why: 'a set of status codes',
  },
  'DistributionConfig.OriginGroups.Items[].Members.Items': {
    order: 'ordered',
    why: 'the first member is the primary origin',
  },
  'DistributionConfig.Origins': {
    order: 'unordered',
    why: 'keyed by Id (schema insertionOrder: false)',
  },
  'DistributionConfig.Origins[].CustomOriginConfig.OriginSSLProtocols': {
    order: 'unordered',
    why: 'a set of protocols',
  },
  'DistributionConfig.Origins[].OriginCustomHeaders': {
    order: 'unordered',
    why: 'keyed by HeaderName; read in a varying order (#7761)',
  },
  'DistributionConfig.Restrictions.GeoRestriction.Locations': {
    order: 'unordered',
    why: 'a set of country codes; read in a varying order (#7761)',
  },
  'DistributionConfig.TenantConfig.ParameterDefinitions': {
    order: 'unordered',
    why: 'keyed by Name',
  },
};
