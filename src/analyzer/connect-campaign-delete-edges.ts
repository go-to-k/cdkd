import type { DeleteOrderingResource, ImplicitDeleteEdge } from './implicit-delete-deps.js';

/**
 * Offboarding refuses while campaigns remain; a literal ConnectInstanceId has no Ref edge, so
 * match the instance being deleted.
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

    // The onboarding resource's physical id is the instance ID; an unresolved template token must
    // not hide an ID read back from AWS.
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
