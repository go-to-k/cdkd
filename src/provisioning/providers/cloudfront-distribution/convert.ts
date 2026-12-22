import type { CloudFrontDistributionProvider } from '../cloudfront-distribution-provider.js';
import {
  QUANTITY_ITEM_FIELDS,
  VIEWER_CERTIFICATE_CFN_TO_SDK,
  TOP_LEVEL_CFN_TO_SDK,
  CACHE_BEHAVIOR_QUANTITY_FIELDS,
  TRUSTED_SIGNER_FIELDS,
  LEGACY_TTL_DEFAULTS,
  CFN_DEFAULT_ERROR_CACHING_MIN_TTL,
} from './shared.js';

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function convertToSdkFormat(
  this: CloudFrontDistributionProvider,
  config: Record<string, unknown>
): Record<string, unknown> {
  const result = { ...config };

  if (result['Comment'] === null || result['Comment'] === undefined) {
    result['Comment'] = '';
  }

  for (const [cfnKey, sdkKey] of Object.entries(TOP_LEVEL_CFN_TO_SDK)) {
    if (result[cfnKey] !== undefined) {
      result[sdkKey] = result[cfnKey];
      delete result[cfnKey];
    }
  }
  if (result['ViewerCertificate'] && typeof result['ViewerCertificate'] === 'object') {
    const viewerCertificate = { ...(result['ViewerCertificate'] as Record<string, unknown>) };
    for (const [cfnKey, sdkKey] of Object.entries(VIEWER_CERTIFICATE_CFN_TO_SDK)) {
      if (viewerCertificate[cfnKey] !== undefined) {
        viewerCertificate[sdkKey] = viewerCertificate[cfnKey];
        delete viewerCertificate[cfnKey];
      }
    }
    // UpdateDistribution requires MinimumProtocolVersion; CloudFormation defaults it to TLSv1 only
    // for the default certificate.
    if (
      (viewerCertificate['CloudFrontDefaultCertificate'] === true ||
        viewerCertificate['CloudFrontDefaultCertificate'] === 'true') &&
      viewerCertificate['MinimumProtocolVersion'] === undefined
    ) {
      viewerCertificate['MinimumProtocolVersion'] = 'TLSv1';
    }
    result['ViewerCertificate'] = viewerCertificate;
  }

  // The SDK's GeoRestriction Quantity is required even when zero.
  if (result['Restrictions'] && typeof result['Restrictions'] === 'object') {
    const restrictions = { ...(result['Restrictions'] as Record<string, unknown>) };
    if (restrictions['GeoRestriction'] && typeof restrictions['GeoRestriction'] === 'object') {
      const geo = { ...(restrictions['GeoRestriction'] as Record<string, unknown>) };
      if (Array.isArray(geo['Locations'])) {
        geo['Items'] = geo['Locations'];
        delete geo['Locations'];
      }
      if (geo['Quantity'] === undefined) {
        if (Array.isArray(geo['Items'])) {
          geo['Quantity'] = (geo['Items'] as unknown[]).length;
        } else {
          // With no Locations, CloudFormation uses RestrictionType none whatever the template
          // says; zero-location lists are refused.
          geo['RestrictionType'] = 'none';
          geo['Quantity'] = 0;
        }
      }
      restrictions['GeoRestriction'] = geo;
    }
    result['Restrictions'] = restrictions;
  }

  // Copy nested objects before filling: the input may be caller-owned state.
  if (result['Logging'] && typeof result['Logging'] === 'object') {
    const logging = { ...(result['Logging'] as Record<string, unknown>) };
    if (logging['IncludeCookies'] === undefined) logging['IncludeCookies'] = false;
    if (logging['Enabled'] === undefined) logging['Enabled'] = true;
    if (logging['Prefix'] === undefined) logging['Prefix'] = '';
    result['Logging'] = logging;
  }

  for (const field of QUANTITY_ITEM_FIELDS) {
    if (result[field] !== undefined) {
      result[field] = this.wrapWithQuantity(result[field]);
    }
  }

  // CloudFront rejects a custom error response without ErrorCachingMinTTL; CloudFormation sends
  // 300.
  if (isObject(result['CustomErrorResponses'])) {
    const errorResponses = { ...result['CustomErrorResponses'] };
    if (Array.isArray(errorResponses['Items'])) {
      errorResponses['Items'] = (errorResponses['Items'] as unknown[]).map((item) =>
        isObject(item) && item['ErrorCachingMinTTL'] === undefined
          ? { ...item, ErrorCachingMinTTL: CFN_DEFAULT_ERROR_CACHING_MIN_TTL }
          : item
      );
    }
    result['CustomErrorResponses'] = errorResponses;
  }

  if (result['DefaultCacheBehavior'] && typeof result['DefaultCacheBehavior'] === 'object') {
    result['DefaultCacheBehavior'] = this.convertCacheBehavior(
      result['DefaultCacheBehavior'] as Record<string, unknown>
    );
  }

  if (result['CacheBehaviors'] && typeof result['CacheBehaviors'] === 'object') {
    const cacheBehaviors = { ...(result['CacheBehaviors'] as Record<string, unknown>) };
    if (Array.isArray(cacheBehaviors['Items'])) {
      cacheBehaviors['Items'] = (cacheBehaviors['Items'] as Record<string, unknown>[]).map((cb) =>
        this.convertCacheBehavior(cb)
      );
    }
    result['CacheBehaviors'] = cacheBehaviors;
  }

  if (result['Origins'] && typeof result['Origins'] === 'object') {
    const origins = { ...(result['Origins'] as Record<string, unknown>) };
    if (Array.isArray(origins['Items'])) {
      origins['Items'] = (origins['Items'] as Record<string, unknown>[]).map((origin) =>
        this.convertOrigin(origin)
      );
    }
    result['Origins'] = origins;
  }

  return result;
}

export function convertToCfnFormat(
  this: CloudFrontDistributionProvider,
  config: Record<string, unknown>
): Record<string, unknown> {
  const result = { ...config };

  delete result['CallerReference'];

  for (const [cfnKey, sdkKey] of Object.entries(TOP_LEVEL_CFN_TO_SDK)) {
    if (result[sdkKey] !== undefined) {
      result[cfnKey] = result[sdkKey];
      delete result[sdkKey];
    }
  }
  if (result['ViewerCertificate'] && typeof result['ViewerCertificate'] === 'object') {
    const viewerCertificate = { ...(result['ViewerCertificate'] as Record<string, unknown>) };
    for (const [cfnKey, sdkKey] of Object.entries(VIEWER_CERTIFICATE_CFN_TO_SDK)) {
      if (viewerCertificate[sdkKey] !== undefined) {
        viewerCertificate[cfnKey] = viewerCertificate[sdkKey];
        delete viewerCertificate[sdkKey];
      }
    }
    result['ViewerCertificate'] = viewerCertificate;
  }

  if (result['Restrictions'] && typeof result['Restrictions'] === 'object') {
    const restrictions = { ...(result['Restrictions'] as Record<string, unknown>) };
    if (restrictions['GeoRestriction'] && typeof restrictions['GeoRestriction'] === 'object') {
      const geo = { ...(restrictions['GeoRestriction'] as Record<string, unknown>) };
      if (Array.isArray(geo['Items'])) {
        geo['Locations'] = geo['Items'];
        delete geo['Items'];
      }
      delete geo['Quantity'];
      restrictions['GeoRestriction'] = geo;
    }
    result['Restrictions'] = restrictions;
  }

  for (const field of QUANTITY_ITEM_FIELDS) {
    if (result[field] !== undefined) {
      result[field] = this.unwrapQuantity(result[field]);
    }
  }

  if (result['DefaultCacheBehavior'] && typeof result['DefaultCacheBehavior'] === 'object') {
    result['DefaultCacheBehavior'] = this.revertCacheBehavior(
      result['DefaultCacheBehavior'] as Record<string, unknown>
    );
  }

  if (Array.isArray(result['CacheBehaviors'])) {
    result['CacheBehaviors'] = (result['CacheBehaviors'] as Record<string, unknown>[]).map((cb) =>
      this.revertCacheBehavior(cb)
    );
  }

  if (Array.isArray(result['Origins'])) {
    result['Origins'] = (result['Origins'] as Record<string, unknown>[]).map((origin) =>
      this.revertOrigin(origin)
    );
  }

  return result;
}

export function unwrapQuantity(this: CloudFrontDistributionProvider, value: unknown): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj['Items'])) {
      return obj['Items'];
    }
  }
  return value;
}

export function revertCacheBehavior(
  this: CloudFrontDistributionProvider,
  behavior: Record<string, unknown>
): Record<string, unknown> {
  const result = { ...behavior };

  // AWS nests CachedMethods inside AllowedMethods; CloudFormation has them as siblings.
  if (result['AllowedMethods'] && typeof result['AllowedMethods'] === 'object') {
    const allowed = result['AllowedMethods'] as Record<string, unknown>;
    if (allowed['CachedMethods'] !== undefined && result['CachedMethods'] === undefined) {
      result['CachedMethods'] = allowed['CachedMethods'];
      const allowedCopy = { ...allowed };
      delete allowedCopy['CachedMethods'];
      result['AllowedMethods'] = allowedCopy;
    }
  }

  for (const fieldPath of CACHE_BEHAVIOR_QUANTITY_FIELDS) {
    // Keep the raw wrapper when Enabled disagrees with the list: CloudFormation cannot spell it,
    // and drift must report it.
    if ((TRUSTED_SIGNER_FIELDS as readonly string[]).includes(fieldPath)) {
      const w = result[fieldPath];
      if (w && typeof w === 'object' && !Array.isArray(w)) {
        const obj = w as Record<string, unknown>;
        const items = obj['Items'];
        if (
          Array.isArray(items) &&
          typeof obj['Enabled'] === 'boolean' &&
          obj['Enabled'] !== items.length > 0
        ) {
          continue;
        }
      }
    }
    const parts = fieldPath.split('.');
    this.unwrapQuantityAtPath(result, parts);
  }

  return result;
}

export function revertOrigin(
  this: CloudFrontDistributionProvider,
  origin: Record<string, unknown>
): Record<string, unknown> {
  const result = { ...origin };

  if (result['CustomHeaders'] !== undefined) {
    result['OriginCustomHeaders'] = this.unwrapQuantity(result['CustomHeaders']);
    delete result['CustomHeaders'];
  }

  if (result['CustomOriginConfig'] && typeof result['CustomOriginConfig'] === 'object') {
    const customOriginConfig = { ...(result['CustomOriginConfig'] as Record<string, unknown>) };
    if (customOriginConfig['OriginSslProtocols'] !== undefined) {
      customOriginConfig['OriginSSLProtocols'] = this.unwrapQuantity(
        customOriginConfig['OriginSslProtocols']
      );
      delete customOriginConfig['OriginSslProtocols'];
    }
    result['CustomOriginConfig'] = customOriginConfig;
  }

  return result;
}

export function unwrapQuantityAtPath(
  this: CloudFrontDistributionProvider,
  obj: Record<string, unknown>,
  path: string[]
): void {
  if (path.length === 0) return;

  if (path.length === 1) {
    const key = path[0]!;
    if (obj[key] !== undefined) {
      obj[key] = this.unwrapQuantity(obj[key]);
    }
    return;
  }

  const [head, ...rest] = path;
  const headKey = head!;
  if (obj[headKey] && typeof obj[headKey] === 'object') {
    const nested = { ...(obj[headKey] as Record<string, unknown>) };
    obj[headKey] = nested;
    this.unwrapQuantityAtPath(nested, rest);
  }
}

export function wrapWithQuantity(this: CloudFrontDistributionProvider, value: unknown): unknown {
  if (Array.isArray(value)) {
    return { Quantity: value.length, Items: value };
  }

  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj['Items']) && obj['Quantity'] === undefined) {
      return { ...obj, Quantity: (obj['Items'] as unknown[]).length };
    }
  }

  return value;
}

export function convertCacheBehavior(
  this: CloudFrontDistributionProvider,
  behavior: Record<string, unknown>
): Record<string, unknown> {
  const result = { ...behavior };

  for (const fieldPath of CACHE_BEHAVIOR_QUANTITY_FIELDS) {
    const parts = fieldPath.split('.');
    this.applyQuantityAtPath(result, parts);
  }

  // The API requires Enabled on these wrappers; always derive it from the list, as true with an
  // empty list is refused.
  for (const key of TRUSTED_SIGNER_FIELDS) {
    const wrapper = result[key];
    if (wrapper && typeof wrapper === 'object' && !Array.isArray(wrapper)) {
      const w = wrapper as Record<string, unknown>;
      const items = w['Items'];
      if (Array.isArray(items)) {
        result[key] = { ...w, Quantity: items.length, Enabled: items.length > 0 };
      } else if (typeof w['Quantity'] === 'number') {
        result[key] = { ...w, Enabled: w['Quantity'] > 0 };
      }
    }
  }

  if (result['CachedMethods'] !== undefined) {
    const allowedMethods: Record<string, unknown> =
      result['AllowedMethods'] && typeof result['AllowedMethods'] === 'object'
        ? { ...(result['AllowedMethods'] as Record<string, unknown>) }
        : { Quantity: 2, Items: ['GET', 'HEAD'] };
    allowedMethods['CachedMethods'] = result['CachedMethods'];
    result['AllowedMethods'] = allowedMethods;
    delete result['CachedMethods'];
  }

  fillLegacyCacheDefaults(result);

  return result;
}

/**
 * The API requires these legacy cache fields CloudFormation treats as optional; TTLs are forbidden
 * beside a CachePolicyId.
 */
function fillLegacyCacheDefaults(behavior: Record<string, unknown>): void {
  const cachePolicyId = behavior['CachePolicyId'];
  if (cachePolicyId === undefined || cachePolicyId === '') {
    for (const [key, value] of Object.entries(LEGACY_TTL_DEFAULTS)) {
      if (behavior[key] === undefined) behavior[key] = value;
    }
  }
  if (isObject(behavior['ForwardedValues'])) {
    const forwarded = { ...behavior['ForwardedValues'] };
    if (forwarded['Headers'] === undefined) forwarded['Headers'] = { Quantity: 0, Items: [] };
    if (forwarded['QueryStringCacheKeys'] === undefined) {
      forwarded['QueryStringCacheKeys'] = { Quantity: 0, Items: [] };
    }
    if (forwarded['Cookies'] === undefined) forwarded['Cookies'] = { Forward: 'none' };
    behavior['ForwardedValues'] = forwarded;
  }
}

export function convertOrigin(
  this: CloudFrontDistributionProvider,
  origin: Record<string, unknown>
): Record<string, unknown> {
  const result = { ...origin };

  if (result['OriginCustomHeaders'] !== undefined) {
    result['CustomHeaders'] = result['OriginCustomHeaders'];
    delete result['OriginCustomHeaders'];
  }

  if (result['CustomHeaders'] !== undefined) {
    result['CustomHeaders'] = this.wrapWithQuantity(result['CustomHeaders']);
  }

  // The API requires OriginAccessIdentity in S3OriginConfig; CloudFormation sends ''.
  if (isObject(result['S3OriginConfig'])) {
    const s3OriginConfig = { ...result['S3OriginConfig'] };
    if (s3OriginConfig['OriginAccessIdentity'] === undefined) {
      s3OriginConfig['OriginAccessIdentity'] = '';
    }
    result['S3OriginConfig'] = s3OriginConfig;
  }

  if (result['CustomOriginConfig'] && typeof result['CustomOriginConfig'] === 'object') {
    const customOriginConfig = { ...(result['CustomOriginConfig'] as Record<string, unknown>) };
    if (customOriginConfig['OriginSSLProtocols'] !== undefined) {
      customOriginConfig['OriginSslProtocols'] = customOriginConfig['OriginSSLProtocols'];
      delete customOriginConfig['OriginSSLProtocols'];
    }
    if (customOriginConfig['OriginSslProtocols'] !== undefined) {
      customOriginConfig['OriginSslProtocols'] = this.wrapWithQuantity(
        customOriginConfig['OriginSslProtocols']
      );
    }
    if (customOriginConfig['HTTPPort'] === null || customOriginConfig['HTTPPort'] === undefined) {
      customOriginConfig['HTTPPort'] = 80;
    }
    if (customOriginConfig['HTTPSPort'] === null || customOriginConfig['HTTPSPort'] === undefined) {
      customOriginConfig['HTTPSPort'] = 443;
    }
    result['CustomOriginConfig'] = customOriginConfig;
  }

  return result;
}

export function applyQuantityAtPath(
  this: CloudFrontDistributionProvider,
  obj: Record<string, unknown>,
  path: string[]
): void {
  if (path.length === 0) return;

  if (path.length === 1) {
    const key = path[0]!;
    if (obj[key] !== undefined) {
      obj[key] = this.wrapWithQuantity(obj[key]);
    }
    return;
  }

  const [head, ...rest] = path;
  const headKey = head!;
  if (obj[headKey] && typeof obj[headKey] === 'object') {
    const nested = { ...(obj[headKey] as Record<string, unknown>) };
    obj[headKey] = nested;
    this.applyQuantityAtPath(nested, rest);
  }
}
