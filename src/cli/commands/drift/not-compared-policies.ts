import type { ResourceState } from '../../../types/state.js';
import type { DriftOutcome } from './outcome.js';

export const MANAGED_POLICY_TYPE = 'AWS::IAM::ManagedPolicy';

export function notComparedManagedPolicyArns(
  resources: Readonly<Record<string, ResourceState>> | undefined,
  outcomes: readonly DriftOutcome[]
): Set<string> {
  const compared = new Set<string>();
  for (const o of outcomes) {
    if (o.kind === 'clean' || o.kind === 'drifted') compared.add(o.logicalId);
  }
  const out = new Set<string>();
  for (const [logicalId, record] of Object.entries(resources ?? {})) {
    if (record?.resourceType !== MANAGED_POLICY_TYPE) continue;
    const arn = record.physicalId;
    if (typeof arn !== 'string' || arn === '' || compared.has(logicalId)) continue;
    out.add(arn);
  }
  return out;
}

/** Policies go first so that principals compared later can read their outcomes. */
export function managedPoliciesFirst<T extends readonly [string, ResourceState]>(
  entries: readonly T[]
): T[] {
  const isPolicy = (e: T): boolean => e[1]?.resourceType === MANAGED_POLICY_TYPE;
  return [...entries.filter(isPolicy), ...entries.filter((e) => !isPolicy(e))];
}

export function restoreEntryOrder(
  outcomes: DriftOutcome[],
  from: number,
  entries: readonly (readonly [string, unknown])[]
): void {
  const rank = new Map<string, number>();
  entries.forEach(([logicalId], i) => rank.set(logicalId, i));
  const tail = outcomes
    .slice(from)
    .map((o, i) => ({ o, i, r: rank.get(o.logicalId) ?? Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map(({ o }) => o);
  outcomes.splice(from, tail.length, ...tail);
}
