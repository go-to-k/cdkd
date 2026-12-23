import type { JsonPatchOp } from './json-patch-generator.js';

export const NAT_GATEWAY_ATTACHMENT_TYPES = [
  'AWS::NetworkManager::ConnectAttachment',
  'AWS::NetworkManager::DirectConnectGatewayAttachment',
  'AWS::NetworkManager::SiteToSiteVpnAttachment',
  'AWS::NetworkManager::VpcAttachment',
] as const;

const TYPES: ReadonlySet<string> = new Set(NAT_GATEWAY_ATTACHMENT_TYPES);

/**
 * Cloud Control's `remove /NatGatewaySupport` alone reports success and leaves the NAT gateway on:
 * the handler never sees the write-only rules go. Removing both sends the empty rule list too.
 */
export function withNatGatewayRulesRemoved(
  resourceType: string,
  patch: JsonPatchOp[],
  previous: Readonly<Record<string, unknown>>,
  desired: Readonly<Record<string, unknown>>
): JsonPatchOp[] {
  const rules = previous['NatGatewayRules'];
  const removesBoth =
    TYPES.has(resourceType) &&
    Object.hasOwn(previous, 'NatGatewaySupport') &&
    Array.isArray(rules) &&
    rules.length > 0 &&
    !Object.hasOwn(desired, 'NatGatewaySupport') &&
    !Object.hasOwn(desired, 'NatGatewayRules');
  return removesBoth ? [...patch, { op: 'add', path: '/NatGatewayRules', value: [] }] : patch;
}
