/**
 * A provider reading changedProperties joins once its readback returns those keys. Keep this a
 * leaf: no provider imports.
 */
export const CHANGED_PROPERTIES_CONSUMER_TYPES: ReadonlySet<string> = new Set([
  'AWS::ServiceDiscovery::Service',
]);

export const EMULATOR_CHANGED_PROPERTIES_CONSUMER_TYPES: ReadonlySet<string> = new Set([
  'AWS::ElasticLoadBalancingV2::ListenerRule',
]);

export function readsChangedProperties(resourceType: string, emulator: boolean): boolean {
  return (
    CHANGED_PROPERTIES_CONSUMER_TYPES.has(resourceType) ||
    (emulator && EMULATOR_CHANGED_PROPERTIES_CONSUMER_TYPES.has(resourceType))
  );
}
