import { sameFilledValue } from '../../../analyzer/drift-filled-value.js';
import { sameScalarText } from '../../../analyzer/drift-scalar-text.js';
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
 * on it, or on a tunnel that can be this one. A declaration without a CIDR is the one tunnel no
 * other declaration names that the record holds its value on.
 */
export function tunnelOptionHold(
  resourceType: string,
  option: string,
  tunnel: Bag,
  bags: { recorded: Bag; live: Bag; declared: Bag }
): string | undefined {
  if (resourceType !== TYPE) return undefined;
  const [recorded, live, declared] = [bags.recorded, bags.live, bags.declared].map((bag) =>
    ownValue(bag, TUNNELS)
  );
  if (!isRecordList(recorded) || !isRecordList(live) || !isRecordList(declared)) return undefined;
  const sets = (own: Bag): boolean => {
    const value = ownValue(own, option);
    return value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0);
  };
  const free = new Set(live);
  const unplaced: Bag[] = [];
  let setHere = false;
  for (const own of declared) {
    const at = tunnelNamedBy(own, live);
    if (at !== undefined) free.delete(at);
    if (!sets(own)) continue;
    if (at === undefined) unplaced.push(own);
    else if (at === tunnel) setHere = true;
  }
  const holding = unplaced.filter((own) => {
    if (CIDRS.some((name) => ownValue(own, name) !== undefined)) return true;
    const value = ownValue(own, option);
    const at = recorded
      .filter((was) => {
        const held = ownValue(was, option);
        return sameFilledValue(value, held) || sameScalarText(value, held);
      })
      .map((was) => tunnelNamedBy(was, live))
      .filter((named) => named !== undefined && free.has(named));
    if (at.length !== 1) return true;
    free.delete(at[0]!);
    return false;
  });
  if (!setHere && !(holding.length > 0 && free.has(tunnel))) return undefined;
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
