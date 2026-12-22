// Keep the .ts extension: scripts/audit-stateful-candidates.ts imports this under bare node, which
// resolves literally.
import { coerceCfnInteger } from './config-shape.ts';

export const WARM_THROUGHPUT_MEMBERS = ['ReadUnitsPerSecond', 'WriteUnitsPerSecond'] as const;

export interface WarmThroughputSpec {
  ReadUnitsPerSecond?: number | undefined;
  WriteUnitsPerSecond?: number | undefined;
}

export interface WarmThroughputCoercion {
  readonly spec?: WarmThroughputSpec;
  readonly droppedMembers: readonly string[];
}

/**
 * Number() accepts hex, exponent etc. that CloudFormation rejects: use for guards only; forwarders
 * to AWS must use toCfnInteger or coerceCfnInteger.
 */
export function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/**
 * Trimming matches the Logs handler only; DynamoDB rejects padded numbers, so DynamoDB forwarders
 * must use coerceCfnInteger, not this.
 */
export function toCfnInteger(value: unknown): number | undefined {
  return coerceCfnInteger(typeof value === 'string' ? value.trim() : value);
}

export function coerceWarmThroughput(raw: unknown): WarmThroughputCoercion {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { droppedMembers: [] };
  const bag = raw as Record<string, unknown>;
  const spec: WarmThroughputSpec = {};
  const droppedMembers: string[] = [];
  for (const member of WARM_THROUGHPUT_MEMBERS) {
    if (bag[member] === undefined) continue;
    const coerced = coerceCfnInteger(bag[member]);
    if (coerced === undefined) {
      droppedMembers.push(member);
      continue;
    }
    spec[member] = coerced;
  }
  if (Object.keys(spec).length === 0) return { droppedMembers };
  return { spec, droppedMembers };
}

/**
 * AWS rejects lowering WarmThroughput. Fails open: only declared members, mixed raise/lower is not
 * a decrease, unknown values are not one.
 */
export function isWarmThroughputDecrease(
  desired: Readonly<WarmThroughputSpec> | undefined,
  live: Readonly<WarmThroughputSpec> | undefined
): boolean {
  if (desired === undefined || live === undefined) return false;
  let sawDecrease = false;
  for (const member of WARM_THROUGHPUT_MEMBERS) {
    if (desired[member] === undefined) continue;
    const wanted = toFiniteNumber(desired[member]);
    const current = toFiniteNumber(live[member]);
    if (wanted === undefined || current === undefined) return false;
    if (wanted > current) return false;
    if (wanted < current) sawDecrease = true;
  }
  return sawDecrease;
}
