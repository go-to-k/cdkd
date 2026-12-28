import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import {
  registerAllProviders,
  type ProviderClasses,
} from '../../../provisioning/register-providers.js';
import type { DeployCommandOptions } from './types.js';

type RouteOptions = Pick<
  DeployCommandOptions,
  'allowUnsupportedTypes' | 'preferSdkRoute' | 'allowUnsupportedProperties'
>;

/**
 * Merge both, never either-or: Commander puts `--prefer-sdk-route` and its deprecated alias on two
 * different properties.
 */
export function preferSdkRouteEntries(options: RouteOptions): string[] {
  return [...(options.preferSdkRoute ?? []), ...(options.allowUnsupportedProperties ?? [])];
}

export function createStackProviderRegistry(
  providerClasses: ProviderClasses,
  options: RouteOptions,
  stateBucket: string
): ProviderRegistry {
  const registry = new ProviderRegistry();
  registerAllProviders(registry, providerClasses);
  registry.setCustomResourceResponseBucket(stateBucket);
  if (options.allowUnsupportedTypes?.length) {
    registry.allowUnsupportedTypes(options.allowUnsupportedTypes);
  }
  const preferSdkRoute = preferSdkRouteEntries(options);
  if (preferSdkRoute.length) registry.allowUnsupportedProperties(preferSdkRoute);
  return registry;
}
