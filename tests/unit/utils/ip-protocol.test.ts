import { describe, expect, it } from 'vite-plus/test';
import { canonicalizeIpProtocolValue } from '../../../src/utils/ip-protocol.js';

describe('canonicalizeIpProtocolValue', () => {
  it.each<[string, string]>([
    ['1', 'icmp'],
    ['6', 'tcp'],
    ['17', 'udp'],
    ['58', 'icmpv6'],
  ])('renames the protocol number %s to %s', (sent, canonical) => {
    expect(canonicalizeIpProtocolValue(sent)).toBe(canonical);
    expect(canonicalizeIpProtocolValue(Number(sent))).toBe(canonical);
  });

  it.each<string>(['-1', '0', '2', '4', '27', '41', '47', '50', '51', '88', '89', '94', '103', '112', '132', '255'])(
    'leaves the un-renamed protocol %s as its string form',
    (sent: string) => {
      expect(canonicalizeIpProtocolValue(sent)).toBe(sent);
      expect(canonicalizeIpProtocolValue(Number(sent))).toBe(sent);
    }
  );

  it.each<[string, string]>([
    ['TCP', 'tcp'],
    ['Tcp', 'tcp'],
    ['UDP', 'udp'],
    ['ICMPv6', 'icmpv6'],
    ['ICMP', 'icmp'],
  ])('lower-cases the canonical protocol name %s', (sent: string, canonical: string) => {
    expect(canonicalizeIpProtocolValue(sent)).toBe(canonical);
  });

  it('leaves an unrecognized string exactly as-is rather than folding its case', () => {
    expect(canonicalizeIpProtocolValue('SomethingElse')).toBe('SomethingElse');
  });

  it('leaves an unresolved intrinsic and other non-protocol shapes untouched', () => {
    const intrinsic = { Ref: 'ProtocolParam' };
    expect(canonicalizeIpProtocolValue(intrinsic)).toBe(intrinsic);
    expect(canonicalizeIpProtocolValue(undefined)).toBeUndefined();
    expect(canonicalizeIpProtocolValue(null)).toBeNull();
    expect(canonicalizeIpProtocolValue(true)).toBe(true);
  });

  it('stringifies EVERY number, not only an integer one', () => {
    expect(canonicalizeIpProtocolValue(6.5)).toBe('6.5');
    expect(canonicalizeIpProtocolValue(Number.NaN)).toBe('NaN');
    expect(canonicalizeIpProtocolValue(Number.POSITIVE_INFINITY)).toBe('Infinity');
  });

  it('does not recognize a non-canonical numeric spelling (recorded bound)', () => {
    expect(canonicalizeIpProtocolValue('06')).toBe('06');
    expect(canonicalizeIpProtocolValue('0x6')).toBe('0x6');
  });
});
