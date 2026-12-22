import { isIPv4 } from 'node:net';
import { hasOwnKey } from '../../../utils/own-keys.js';

const count = 'SecondaryPrivateIpAddressCount';
const addresses = 'SecondaryPrivateIpAddresses';

/** A recorded count wins over the list: --accept can update only the count and leave a stale list. */
export function natSecondaryReadback(
  resourceType: string,
  bag: Record<string, unknown>,
  declared: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (resourceType !== 'AWS::EC2::NatGateway' || !declared) return bag;
  const byCount = hasOwnKey(declared, count);
  if (byCount === hasOwnKey(declared, addresses)) return bag;
  const echo = byCount ? addresses : count;
  // Cloud Control omits both fields after the last address is released; keep the declared key for
  // --accept.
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
 * Cloud Control refuses a count of 0, so clear the list instead, changing only the provider
 * inputs.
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
