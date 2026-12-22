/**
 * EC2 renames only protocols 1, 6, 17 and 58 to names (others read back as numbers) and
 * lower-cases names.
 */

const PROTOCOL_NUMBER_TO_NAME: ReadonlyMap<string, string> = new Map([
  ['1', 'icmp'],
  ['6', 'tcp'],
  ['17', 'udp'],
  ['58', 'icmpv6'],
]);

const CANONICAL_PROTOCOL_NAMES: ReadonlySet<string> = new Set(PROTOCOL_NUMBER_TO_NAME.values());

/**
 * Stringify every number, non-integers too: rule-identity keys must match AWS's strings and keep
 * NaN and Infinity distinct.
 */
export function canonicalizeIpProtocolValue(value: unknown): unknown {
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else if (typeof value === 'number') {
    text = String(value);
  } else {
    return value;
  }

  const renamed = PROTOCOL_NUMBER_TO_NAME.get(text);
  if (renamed !== undefined) return renamed;

  const lowered = text.toLowerCase();
  if (CANONICAL_PROTOCOL_NAMES.has(lowered)) return lowered;

  return text;
}
