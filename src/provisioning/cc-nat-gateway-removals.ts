import { mayBeHeld } from './cc-unread-previous.js';
import type { JsonPatchOp } from './json-patch-generator.js';
import type { UpdateContext } from '../types/resource.js';

export const NAT_GATEWAY_ATTACHMENT_TYPES = [
  'AWS::NetworkManager::ConnectAttachment',
  'AWS::NetworkManager::DirectConnectGatewayAttachment',
  'AWS::NetworkManager::SiteToSiteVpnAttachment',
  'AWS::NetworkManager::VpcAttachment',
] as const;

const TYPES: ReadonlySet<string> = new Set(NAT_GATEWAY_ATTACHMENT_TYPES);
/** The template's spelling, then Cloud Control's. */
const OFF: ReadonlySet<unknown> = new Set(['DISABLE', 'DISABLED']);

/**
 * Cloud Control's `remove /NatGatewaySupport` alone reports success and leaves the NAT gateway on:
 * the handler never sees the write-only rules go. Removing both sends the empty rule list too.
 */
export function withNatGatewayRulesRemoved(
  resourceType: string,
  patch: JsonPatchOp[],
  previous: Readonly<Record<string, unknown>>,
  desired: Readonly<Record<string, unknown>>,
  context?: UpdateContext
): JsonPatchOp[] {
  if (
    !TYPES.has(resourceType) ||
    !Object.hasOwn(previous, 'NatGatewaySupport') ||
    Object.hasOwn(desired, 'NatGatewaySupport') ||
    Object.hasOwn(desired, 'NatGatewayRules')
  ) {
    return patch;
  }
  // AWS enables the gateway only with rules, so an enabled one always has rules to remove.
  if (OFF.has(previous['NatGatewaySupport']) && !mayBeHeld('NatGatewayRules', previous, context)) {
    return patch;
  }
  return [...patch, { op: 'add', path: '/NatGatewayRules', value: [] }];
}
