import type { CanonicalizePropertiesFn } from '../analyzer/diff-calculator.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import type { ResourceProvider } from '../types/resource.js';
import { getLogger } from '../utils/logger.js';

/** `getProvider` throws for an unregistered type, so probe with `hasProvider` first. */
export interface ProviderLookup {
  hasProvider(resourceType: string): boolean;
  getProvider(resourceType: string): ResourceProvider;
}

export function makeCanonicalizePropertiesFn(registry: ProviderLookup): CanonicalizePropertiesFn {
  const logger = getLogger().child('canonicalize-properties');
  return (resourceType, properties) => {
    try {
      if (!registry.hasProvider(resourceType)) return properties;
      const provider = registry.getProvider(resourceType);
      return provider.canonicalizeDesiredProperties?.(resourceType, properties) ?? properties;
    } catch (error) {
      logger.debug(
        `canonicalizeDesiredProperties failed for ${resourceType}: ${
          describeAwsFailure(error).detail
        }`
      );
      return properties;
    }
  };
}
