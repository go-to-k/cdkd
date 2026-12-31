import { coerceCfnBoolean } from '../../config-shape.js';
import { isPlainImportValue, VALUE_NOT_SHOWN } from '../../import-helpers.js';

/**
 * The physical id is unvalidated state: print it raw beside a pasteable flag or `aws` command and
 * its `$( )` can run.
 */
export function shownId(id: string): string {
  return isPlainImportValue(id) ? id : VALUE_NOT_SHOWN;
}

/**
 * OriginGroups is excluded on purpose: CFn already uses `{ Quantity, Items }` for it, so it passes
 * through untouched.
 */
export const QUANTITY_ITEM_FIELDS = [
  'Origins',
  'CacheBehaviors',
  'CustomErrorResponses',
  'Aliases',
];

export const DEPENDENCY_MISSING_CLASS = /NotFound|^NoSuch|DoesNotExist/;

export const VIEWER_CERTIFICATE_CFN_TO_SDK: Record<string, string> = {
  AcmCertificateArn: 'ACMCertificateArn',
  SslSupportMethod: 'SSLSupportMethod',
  IamCertificateId: 'IAMCertificateId',
};

export const TOP_LEVEL_CFN_TO_SDK: Record<string, string> = {
  IPV6Enabled: 'IsIPV6Enabled',
};

const LOGGING_OFF = { Enabled: false, IncludeCookies: false, Bucket: '', Prefix: '' };

// CloudFormation clears the prefix even when declared, but keeps the cookie setting.
export function loggingWithoutBucket(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const logging = value as Record<string, unknown>;
  if (logging['Enabled'] !== undefined) return undefined;
  const bucket = logging['Bucket'];
  if (bucket !== '' && (bucket !== undefined || logging['IncludeCookies'] === undefined))
    return undefined;
  return {
    ...LOGGING_OFF,
    IncludeCookies: logging['IncludeCookies'] === undefined ? false : logging['IncludeCookies'],
  };
}

export const REMOVAL_RESET_DEFAULTS: Record<string, unknown> = {
  Aliases: { Quantity: 0, Items: [] },
  CacheBehaviors: { Quantity: 0, Items: [] },
  Comment: '',
  ContinuousDeploymentPolicyId: '',
  CustomErrorResponses: { Quantity: 0, Items: [] },
  DefaultRootObject: '',
  HttpVersion: 'http1.1',
  Logging: LOGGING_OFF,
  OriginGroups: { Quantity: 0, Items: [] },
  PriceClass: 'PriceClass_All',
  Restrictions: { GeoRestriction: { RestrictionType: 'none', Quantity: 0, Items: [] } },
  // UpdateDistribution refuses a ViewerCertificate without MinimumProtocolVersion.
  ViewerCertificate: { CloudFrontDefaultCertificate: true, MinimumProtocolVersion: 'TLSv1' },
  WebACLId: '',
};

/** Members with no off value: UpdateDistribution clears each when the config lacks it. */
export const REMOVAL_OMITTED_MEMBERS: ReadonlySet<string> = new Set([
  'CacheTagConfig',
  'ConnectionFunctionAssociation',
  'TenantConfig',
  'ViewerMtlsConfig',
]);

/**
 * CloudFront writes a staging distribution's own policy id when a policy names it, and refuses an
 * update that changes it.
 */
export function isStagingConfig(config: Readonly<Record<string, unknown>>): boolean {
  return coerceCfnBoolean(config['Staging']) === true;
}

export const LEGACY_TTL_DEFAULTS = { MinTTL: 0, DefaultTTL: 86400, MaxTTL: 31536000 } as const;

export const CFN_DEFAULT_ERROR_CACHING_MIN_TTL = 300;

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

export const TRUSTED_SIGNER_FIELDS = ['TrustedSigners', 'TrustedKeyGroups'] as const;

/**
 * `unordered` lists are sets or uniquely keyed, returned in CloudFront's own order; `ordered` ones
 * CloudFront acts on in order.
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
