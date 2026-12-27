import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import { logOperand, maskValueLeaves } from '../masking-display.js';
import { markNonRetryable } from '../../retryable-errors.js';
import { type ResolverContext } from '../support.js';
import { SECRET_MASK } from '../../secret-redaction.js';
import { type ComputedOperand, maskedOperands, taintComputedResult } from '../computed-taint.js';

export async function resolveCidr(
  resolver: IntrinsicFunctionResolver,
  args: [unknown, unknown, unknown],
  context: ResolverContext
): Promise<string[]> {
  const [rawIpBlock, rawCount, rawCidrBits] = args;
  const ipBlock = (await resolver.resolveValue(rawIpBlock, context)) as string;
  const resolvedCount = await resolver.resolveValue(rawCount, context);
  const resolvedCidrBits = await resolver.resolveValue(rawCidrBits, context);
  const operands: ComputedOperand[] = [
    { node: rawIpBlock, value: ipBlock },
    { node: rawCount, value: resolvedCount },
    { node: rawCidrBits, value: resolvedCidrBits },
  ];
  const masked = maskedOperands(resolver, operands, context);
  const count = Number(resolvedCount);
  const cidrBits = Number(resolvedCidrBits);

  if (!ipBlock || typeof ipBlock !== 'string') {
    throw markNonRetryable(
      new Error(
        `Fn::Cidr: ipBlock must be a string, got ${typeof ipBlock}: ${logOperand(resolver, JSON.stringify(maskValueLeaves(resolver, ipBlock, context)), context, { render: String })}`
      )
    );
  }

  // Log `count` / `cidrBits` through the builder: they come from `resolveValue`, and a numeric
  // secret can survive `Number()`.
  resolver.logger.debug(
    `Resolving Fn::Cidr: ipBlock=${logOperand(resolver, JSON.stringify(maskValueLeaves(resolver, ipBlock, context)), context, { render: 'plain' })}, count=${logOperand(resolver, masked[1] ? SECRET_MASK : String(count), context, { render: 'plain' })}, cidrBits=${logOperand(resolver, masked[2] ? SECRET_MASK : String(cidrBits), context, { render: 'plain' })}`
  );
  // The results, their count and their prefix length are all computed from the operands.
  taintComputedResult(masked);

  const isIpv6 = ipBlock.includes(':');
  const results: string[] = [];

  if (isIpv6) {
    const [baseAddr, prefixStr] = ipBlock.split('/');
    const basePrefix = parseInt(prefixStr!, 10);
    const subnetPrefix = 128 - cidrBits;

    const expanded = expandIPv6(resolver, baseAddr!);
    const addrBigInt = ipv6ToBigInt(resolver, expanded);

    const subnetSize = BigInt(1) << BigInt(128 - subnetPrefix);

    const prefixMask =
      (BigInt(1) << BigInt(128)) -
      BigInt(1) -
      ((BigInt(1) << BigInt(128 - basePrefix)) - BigInt(1));
    const networkBase = addrBigInt & prefixMask;

    for (let i = 0; i < count; i++) {
      const subnetAddr = networkBase + subnetSize * BigInt(i);
      results.push(`${bigIntToIPv6(resolver, subnetAddr)}/${subnetPrefix}`);
    }
  } else {
    const [baseAddr, prefixStr] = ipBlock.split('/');
    const basePrefix = parseInt(prefixStr!, 10);
    const subnetPrefix = 32 - cidrBits;

    const parts = baseAddr!.split('.').map(Number);
    const baseInt = ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
    const subnetSize = 1 << (32 - subnetPrefix);
    const prefixMask = (0xffffffff << (32 - basePrefix)) >>> 0;
    const networkBase = (baseInt & prefixMask) >>> 0;

    for (let i = 0; i < count; i++) {
      const subnetAddr = (networkBase + subnetSize * i) >>> 0;
      const a = (subnetAddr >>> 24) & 0xff;
      const b = (subnetAddr >>> 16) & 0xff;
      const c = (subnetAddr >>> 8) & 0xff;
      const d = subnetAddr & 0xff;
      results.push(`${a}.${b}.${c}.${d}/${subnetPrefix}`);
    }
  }

  // Keep the leaf walk: redundant only while `results` holds computed values.
  resolver.logger.debug(
    `Fn::Cidr result: ${logOperand(resolver, JSON.stringify(maskValueLeaves(resolver, results, context)), context, { render: 'plain' })}`
  );
  return results;
}

export function expandIPv6(_resolver: IntrinsicFunctionResolver, addr: string): string {
  if (addr.includes('::')) {
    const [left, right] = addr.split('::');
    const leftParts = left ? left.split(':') : [];
    const rightParts = right ? right.split(':') : [];
    const missing = 8 - leftParts.length - rightParts.length;
    const middle = Array.from({ length: missing }, () => '0000');
    const all = [...leftParts, ...middle, ...rightParts];
    return all.map((p: string) => p.padStart(4, '0')).join(':');
  }
  return addr
    .split(':')
    .map((p) => p.padStart(4, '0'))
    .join(':');
}

export function ipv6ToBigInt(_resolver: IntrinsicFunctionResolver, expanded: string): bigint {
  const parts = expanded.split(':');
  let result = BigInt(0);
  for (const part of parts) {
    result = (result << BigInt(16)) | BigInt(parseInt(part, 16));
  }
  return result;
}

export function bigIntToIPv6(_resolver: IntrinsicFunctionResolver, n: bigint): string {
  const parts: string[] = [];
  for (let i = 7; i >= 0; i--) {
    parts.push(((n >> BigInt(i * 16)) & BigInt(0xffff)).toString(16));
  }
  return parts.join(':');
}
