/**
 * AWS canonicalizes CIDRs on CreateRoute. `undefined` for non-IPv4 is load-bearing: export treats
 * that divergence as inconclusive.
 */
export function canonicalizeIpv4Cidr(value: string): string | undefined {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(value);
  if (!match) return undefined;
  const octets = [match[1]!, match[2]!, match[3]!, match[4]!].map(Number);
  const prefixLength = Number(match[5]!);
  if (prefixLength > 32 || octets.some((octet) => octet > 255)) return undefined;
  const address = ((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0;
  const mask = prefixLength === 0 ? 0 : (0xffffffff << (32 - prefixLength)) >>> 0;
  const network = (address & mask) >>> 0;
  const networkOctets = [
    network >>> 24,
    (network >>> 16) & 0xff,
    (network >>> 8) & 0xff,
    network & 0xff,
  ];
  return `${networkOctets.join('.')}/${prefixLength}`;
}
