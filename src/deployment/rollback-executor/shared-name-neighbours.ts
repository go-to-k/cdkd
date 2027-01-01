import type { ResourceState } from '../../types/state.js';
import { inlinePolicyNeighbours } from '../inline-policy-claims.js';
import { recordSetKey } from '../../provisioning/providers/route53/record-set-key.js';

type Op = { logicalId: string; previousState?: ResourceState | undefined };

const ANY = '*';

/** The record sets a record may name, zone aside; `ANY` where one is not readable. */
function recordSetKeys(record: ResourceState | undefined): string[] {
  if (record === undefined || record === null || typeof record !== 'object') return [];
  const props = record.properties ?? {};
  if (record.resourceType === 'AWS::Route53::RecordSet') return [recordSetKey(props) ?? ANY];
  if (record.resourceType !== 'AWS::Route53::RecordSetGroup') return [];
  const sets = props['RecordSets'];
  if (!Array.isArray(sets)) return [ANY];
  return sets.map((r) =>
    typeof r === 'object' && r !== null && !Array.isArray(r)
      ? (recordSetKey(r as Record<string, unknown>) ?? ANY)
      : ANY
  );
}

function recordSetNeighbours(
  ops: readonly Op[],
  stateResources: Readonly<Record<string, ResourceState>>
): Map<string, string[]> {
  const keysOf = new Map<string, Set<string>>();
  for (const op of ops) {
    const current = Object.hasOwn(stateResources, op.logicalId)
      ? stateResources[op.logicalId]
      : undefined;
    const keys = [...recordSetKeys(current), ...recordSetKeys(op.previousState)];
    if (keys.length === 0) continue;
    keysOf.set(op.logicalId, new Set([...(keysOf.get(op.logicalId) ?? []), ...keys]));
  }
  const meets = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
    a.has(ANY) || b.has(ANY) || [...a].some((k) => b.has(k));
  const out = new Map<string, string[]>();
  for (const [a, ka] of keysOf)
    for (const [b, kb] of keysOf)
      if (a !== b && meets(ka, kb)) out.set(a, [...(out.get(a) ?? []), b]);
  return out;
}

/**
 * For each op, the other ops whose current or old record may name the same AWS-side object it
 * writes in place (an inline policy on a principal, a Route 53 record set): replaying one while
 * the other stays overwrites or deletes what the other's record holds.
 */
export function sharedNameNeighbours(
  ops: readonly Op[],
  stateResources: Readonly<Record<string, ResourceState>>
): Map<string, string[]> {
  const out = inlinePolicyNeighbours(ops, stateResources);
  for (const [id, others] of recordSetNeighbours(ops, stateResources))
    out.set(id, [...new Set([...(out.get(id) ?? []), ...others])]);
  return out;
}
