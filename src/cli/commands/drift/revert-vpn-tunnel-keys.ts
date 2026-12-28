import { ownValue } from '../../../utils/own-keys.js';
import { isPlainRecord } from './revert-merge.js';

type Bag = Record<string, unknown>;

const CIDRS = ['TunnelInsideCidr', 'TunnelInsideIpv6Cidr'];

/**
 * The tunnels to send with each declared pre-shared key on the tunnel its CIDR names. `undefined`
 * when a key names no single tunnel: a key must never reach the wrong one.
 */
export function withDeclaredTunnelKeys(
  resourceType: string,
  property: string,
  send: unknown,
  declared: unknown
): unknown[] | undefined {
  if (resourceType !== 'AWS::EC2::VPNConnection') return undefined;
  if (property !== 'VpnTunnelOptionsSpecifications') return undefined;
  if (!isRecordList(send) || !isRecordList(declared)) return undefined;
  const keyOf = (tunnel: Bag): unknown => ownValue(tunnel, 'PreSharedKey') ?? undefined;
  const keys = new Map<Bag, unknown>();
  for (const own of declared.filter((tunnel) => keyOf(tunnel) !== undefined)) {
    const named = CIDRS.filter((name) => ownValue(own, name) !== undefined);
    const at = send.filter((tunnel) =>
      named.every((name) => ownValue(tunnel, name) === ownValue(own, name))
    );
    if (named.length === 0 || at.length !== 1 || keys.has(at[0]!)) return undefined;
    keys.set(at[0]!, keyOf(own));
  }
  return send.map((tunnel) =>
    keys.has(tunnel) ? { ...tunnel, PreSharedKey: keys.get(tunnel) } : tunnel
  );
}

function isRecordList(value: unknown): value is Bag[] {
  return Array.isArray(value) && value.every(isPlainRecord);
}
