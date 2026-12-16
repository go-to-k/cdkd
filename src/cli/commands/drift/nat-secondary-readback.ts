import { isIPv4 } from 'node:net';
import { hasOwnKey } from '../../../utils/own-keys.js';

/**
 * A NAT gateway read can carry both the count and the secondary addresses.
 * Only the template distinguishes AWS-assigned addresses from named ones.
 * Keep that representation on both sides of the patch. A remove operation
 * would target the live allocation (go-to-k/cdkd#8336).
 * A recorded count wins over the list length because --accept can update
 * just the count and leave an older list alongside it.
 */
export function natSecondaryReadback(
  resourceType: string,
  bag: Record<string, unknown>,
  declared: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (resourceType !== 'AWS::EC2::NatGateway' || !declared) return bag;
  const count = 'SecondaryPrivateIpAddressCount';
  const addresses = 'SecondaryPrivateIpAddresses';
  const byCount = hasOwnKey(declared, count);
  if (byCount === hasOwnKey(declared, addresses)) return bag;
  const echo = byCount ? addresses : count;
  if (!hasOwnKey(bag, echo)) {
    // Cloud Control omits both fields after the last secondary address
    // is released. Persist a numeric zero on --accept so an older list
    // cannot bring the previous count back on the next comparison.
    if (byCount && !hasOwnKey(bag, count)) return { ...bag, [count]: 0 };
    return bag;
  }
  const { [echo]: value, ...rest } = bag;
  if (
    byCount &&
    !hasOwnKey(bag, count) &&
    Array.isArray(value) &&
    value.every((ip) => typeof ip === 'string' && isIPv4(ip))
  ) {
    rest[count] = value.length;
  }
  return rest;
}
