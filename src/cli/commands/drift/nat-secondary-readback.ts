import { isIPv4 } from 'node:net';
import { hasOwnKey } from '../../../utils/own-keys.js';

const count = 'SecondaryPrivateIpAddressCount';
const addresses = 'SecondaryPrivateIpAddresses';

/**
 * A NAT gateway read can carry both the count and the secondary addresses.
 * Only the template distinguishes AWS-assigned addresses from named ones.
 * Compare and revert the declared form, except for the clear below. A remove operation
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
  const byCount = hasOwnKey(declared, count);
  if (byCount === hasOwnKey(declared, addresses)) return bag;
  const echo = byCount ? addresses : count;
  // Cloud Control omits both fields after the last secondary address
  // is released. Keep the declared key on --accept: the next comparison
  // walks recorded keys, and an older list could revive a deleted count.
  if (!hasOwnKey(bag, addresses) && !hasOwnKey(bag, count))
    return byCount ? { ...bag, [count]: 0 } : { ...bag, [addresses]: [] };
  if (!hasOwnKey(bag, echo)) return bag;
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

/**
 * Cloud Control refuses a count of zero (minimum 1). Clearing the list
 * releases the last addresses. Change only the provider inputs so an
 * accepted zero stays a count for the next comparison (#8336).
 */
export function natSecondaryRevert(
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  declared: Record<string, unknown> | undefined
) {
  const live = previous[count];
  if (
    declared &&
    hasOwnKey(declared, count) &&
    !hasOwnKey(declared, addresses) &&
    desired[count] === 0 &&
    typeof live === 'number' &&
    live > 0
  ) {
    const { [count]: _zero, ...target } = desired;
    const { [count]: _current, ...before } = previous;
    return { desired: { ...target, [addresses]: [] }, previous: before };
  }
  return { desired, previous };
}
