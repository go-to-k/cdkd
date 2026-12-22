import type { WarmThroughput } from '@aws-sdk/client-dynamodb';
import {
  WARM_THROUGHPUT_MEMBERS,
  coerceWarmThroughput as coerceWarmThroughputSpec,
  toFiniteNumber,
} from '../../dynamodb-warm-throughput.js';
import { dynamicReferenceTokens, SECRET_MASK } from '../../../deployment/secret-redaction.js';
import { isPlainCapacityBlock } from './table-helpers.js';

/**
 * The only send rule: write sites and drift must agree, or drift reports an AWS-computed value the
 * template never sent.
 */
export function isSendableWarmThroughput(value: unknown): boolean {
  return coerceWarmThroughput(value) !== undefined;
}

/**
 * Send numbers (DynamoDB rejects numeric strings) and drop unusable members; AWS accepts a
 * one-member block.
 */
export function coerceWarmThroughput(
  value: unknown
): { spec: WarmThroughput; dropped: string[] } | undefined {
  const { spec, droppedMembers } = coerceWarmThroughputSpec(value);
  if (spec === undefined) return undefined;
  return { spec, dropped: [...droppedMembers] };
}

/**
 * A recorded {{resolve:...}} token or state mask counts as sent: state keeps these instead of the
 * resolved value.
 */
export function isRecordedSentStandIn(value: unknown): boolean {
  return (
    typeof value === 'string' && (dynamicReferenceTokens(value).length > 0 || value === SECRET_MASK)
  );
}

export function sentWarmThroughputMembers(value: unknown): ReadonlySet<string> {
  const members = new Set<string>();
  const coerced = coerceWarmThroughput(value);
  for (const member of WARM_THROUGHPUT_MEMBERS) {
    if (coerced?.spec[member] !== undefined) members.add(member);
    else if (isPlainCapacityBlock(value) && isRecordedSentStandIn(value[member])) {
      members.add(member);
    }
  }
  return members;
}

export function wasSentWarmThroughput(value: unknown): boolean {
  return sentWarmThroughputMembers(value).size > 0;
}

export function readbackWarmThroughput(
  live: WarmThroughputUnits,
  members: ReadonlySet<string> | undefined,
  declared?: unknown
): Record<string, unknown> | undefined {
  // While Status is UPDATING, AWS still reports the old value, so read the declared one unless the
  // live value is higher.
  const moving = live.Status === 'UPDATING' ? coerceWarmThroughput(declared)?.spec : undefined;
  const out: Record<string, unknown> = {};
  for (const member of WARM_THROUGHPUT_MEMBERS) {
    const value = live[member];
    if (value === undefined) continue;
    if (members !== undefined && !members.has(member)) continue;
    const target = moving?.[member];
    out[member] = target === undefined ? value : Math.max(value, target);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Trim by what was declared and sent, never by what the live block omits. */
export function trimUnsentWarmMembers(baselineBlock: unknown, sent: ReadonlySet<string>): unknown {
  if (sent.size === 0 || !isPlainCapacityBlock(baselineBlock)) return baselineBlock;
  const unsent = WARM_THROUGHPUT_MEMBERS.filter(
    (member) => member in baselineBlock && !sent.has(member)
  );
  if (unsent.length === 0) return baselineBlock;
  const trimmed = { ...baselineBlock };
  for (const member of unsent) delete trimmed[member];
  return trimmed;
}

export function isRefusedWarmThroughput(value: unknown): boolean {
  if (value === undefined) return false;
  if (!value) return false;
  return !isSendableWarmThroughput(value);
}

/** An empty bag means nothing was recorded, not that the key is absent. */
export function desiredBagIsInformative(properties?: Record<string, unknown>): boolean {
  return properties !== undefined && Object.keys(properties).length > 0;
}

/** Answers true for an uninformative bag, so write sites must use isSendableWarmThroughput instead. */
export function declaresWarmThroughput(properties?: Record<string, unknown>): boolean {
  if (!desiredBagIsInformative(properties)) return true;
  return properties !== undefined && wasSentWarmThroughput(properties['WarmThroughput']);
}

export interface WarmThroughputUnits {
  ReadUnitsPerSecond?: number | undefined;
  WriteUnitsPerSecond?: number | undefined;
  Status?: string | undefined;
}

/**
 * Fail open: a false match silently drops a requested raise, while a false mismatch only costs a
 * redundant call.
 */
export function warmThroughputAlreadyMatches(
  desired: WarmThroughput,
  live: WarmThroughputUnits | undefined
): boolean {
  if (live === undefined) return false;
  let compared = 0;
  for (const member of WARM_THROUGHPUT_MEMBERS) {
    if (desired[member] === undefined) continue;
    const wanted = toFiniteNumber(desired[member]);
    const current = toFiniteNumber(live[member]);
    if (wanted === undefined || current === undefined) return false;
    if (wanted !== current) return false;
    compared++;
  }
  return compared > 0;
}
