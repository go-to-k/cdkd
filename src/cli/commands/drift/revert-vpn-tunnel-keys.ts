import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { ownValue } from '../../../utils/own-keys.js';
import { isPlainRecord } from './revert-merge.js';

type Bag = Record<string, unknown>;

const TYPE = 'AWS::EC2::VPNConnection';
const TUNNELS = 'VpnTunnelOptionsSpecifications';
const CIDRS = ['TunnelInsideCidr', 'TunnelInsideIpv6Cidr'];

/** The one tunnel all the CIDRs of `own` name, or `undefined`. */
function tunnelNamedBy(own: Bag, tunnels: readonly Bag[]): Bag | undefined {
  const named = CIDRS.filter((name) => ownValue(own, name) !== undefined);
  if (named.length === 0) return undefined;
  const at = tunnels.filter((tunnel) =>
    named.every((name) => ownValue(tunnel, name) === ownValue(own, name))
  );
  return at.length === 1 ? at[0] : undefined;
}

/**
 * Why the default of `option` must not be sent to the live `tunnel`: the template sets the option
 * on it, or on a tunnel no CIDR names, which can be this one.
 */
export function tunnelOptionHold(
  resourceType: string,
  option: string,
  tunnel: Bag,
  bags: { live: Bag; declared: Bag }
): string | undefined {
  if (resourceType !== TYPE) return undefined;
  const [live, declared] = [ownValue(bags.live, TUNNELS), ownValue(bags.declared, TUNNELS)];
  if (!isRecordList(live) || !isRecordList(declared)) return undefined;
  const isSet = (value: unknown): boolean =>
    value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0);
  const names = declared
    .filter((own) => isSet(ownValue(own, option)))
    .map((own) => tunnelNamedBy(own, live));
  if (!names.some((named) => named === undefined || named === tunnel)) return undefined;
  return (
    'The template sets a tunnel option that the recorded state lacks for a tunnel, so cdkd left ' +
    'that option as AWS holds it. If the live value is right, record it with ' +
    `${proseQuoted(cdkdRemedy('cdkd state refresh-observed'))}. If it is not, set the option on ` +
    'the tunnel in EC2.'
  );
}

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
  if (resourceType !== TYPE) return undefined;
  if (property !== TUNNELS) return undefined;
  if (!isRecordList(send) || !isRecordList(declared)) return undefined;
  const keyOf = (tunnel: Bag): unknown => ownValue(tunnel, 'PreSharedKey') ?? undefined;
  const keys = new Map<Bag, unknown>();
  for (const own of declared.filter((tunnel) => keyOf(tunnel) !== undefined)) {
    const at = tunnelNamedBy(own, send);
    if (at === undefined || keys.has(at)) return undefined;
    keys.set(at, keyOf(own));
  }
  return send.map((tunnel) =>
    keys.has(tunnel) ? { ...tunnel, PreSharedKey: keys.get(tunnel) } : tunnel
  );
}

function isRecordList(value: unknown): value is Bag[] {
  return Array.isArray(value) && value.every(isPlainRecord);
}
