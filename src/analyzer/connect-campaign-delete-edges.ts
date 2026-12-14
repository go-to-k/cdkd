import type { DeleteOrderingResource, ImplicitDeleteEdge } from './implicit-delete-deps.js';

/**
 * Offboarding refuses while campaigns remain. Revoke integration access
 * while onboarding still exists too. Literal ConnectInstanceId values have
 * no Ref edge, so match the specific instance being deleted (#8313).
 */
export function connectCampaignDeleteEdges(
  resources: Record<string, DeleteOrderingResource>,
  adder: { add(first: string, then: string): void; edges: ImplicitDeleteEdge[] }
): ImplicitDeleteEdge[] {
  const parents = new Map<string, string[]>();
  const children: [string, string][] = [];
  for (const [id, resource] of Object.entries(resources)) {
    const type = resource?.resourceType;
    const parent = type === 'AWS::ConnectCampaignsV2::InstanceOnboarding';
    if (
      !parent &&
      type !== 'AWS::ConnectCampaignsV2::Campaign' &&
      type !== 'AWS::ConnectCampaignsV2::InstanceIntegration'
    )
      continue;

    // ConnectInstanceId is create-only on all three. The onboarding
    // resource's primary identifier is the Connect instance ID itself.
    // An unresolved template token must not hide an ID read back from AWS.
    const instance = [
      parent ? resource.physicalId : undefined,
      resource.observedProperties?.['ConnectInstanceId'],
      resource.properties?.['ConnectInstanceId'],
    ].find(
      (value): value is string => typeof value === 'string' && /^[a-zA-Z0-9_.-]+$/.test(value)
    );
    if (!instance) continue;
    if (parent) {
      const ids = parents.get(instance) ?? [];
      ids.push(id);
      parents.set(instance, ids);
    } else {
      children.push([id, instance]);
    }
  }
  for (const [child, instance] of children) {
    for (const parent of parents.get(instance) ?? []) adder.add(child, parent);
  }
  return adder.edges;
}
