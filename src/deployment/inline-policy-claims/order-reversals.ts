import type { InlinePolicyPrincipalKind } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import {
  ANY,
  POLICY_LIST_FIELDS,
  isStandaloneInlinePolicyType,
  nameKey,
  policiesNames,
  principalKindOf,
  standaloneInlinePolicyOf,
} from './names.js';

function recordInlinePolicyKeys(record: ResourceState | undefined): string[] {
  if (record === undefined || record === null || typeof record !== 'object') return [];
  const props = record.properties ?? {};
  const keys: string[] = [];
  const add = (kind: InlinePolicyPrincipalKind, principal: unknown, name: unknown): void => {
    keys.push(JSON.stringify([kind, nameKey(principal), nameKey(name)]));
  };
  const standalone = standaloneInlinePolicyOf(record.resourceType, props);
  if (standalone !== undefined) {
    add(standalone.kind, standalone.principal, standalone.policyName);
    return keys;
  }
  if (record.resourceType === 'AWS::IAM::Policy') {
    const names = [
      props['PolicyName'],
      typeof record.physicalId === 'string' ? record.physicalId.split(':')[0] : record.physicalId,
    ];
    for (const kind of ['role', 'group', 'user'] as const) {
      const listed = props[POLICY_LIST_FIELDS[kind]];
      if (listed === undefined || listed === null) continue;
      const principals = Array.isArray(listed) ? (listed as unknown[]) : [undefined];
      for (const p of principals) for (const n of names) add(kind, p, n);
    }
    return keys;
  }
  const kind = principalKindOf(record.resourceType);
  if (kind === undefined) return keys;
  for (const name of policiesNames(props['Policies'])) add(kind, record.physicalId, name);
  return keys;
}

const meets = (a: string, b: string): boolean => a === ANY || b === ANY || a === b;

function collide(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const ka of a) {
    const [kindA, pA, nA] = JSON.parse(ka) as [string, string, string];
    for (const kb of b) {
      const [kindB, pB, nB] = JSON.parse(kb) as [string, string, string];
      if (kindA === kindB && meets(pA, pB) && meets(nA, nB)) return true;
    }
  }
  return false;
}

/**
 * For each op, the other ops whose current or old record may name the same inline policy on the
 * same principal: replaying one while the other stays overwrites or deletes the policy it holds.
 */
export function inlinePolicyNeighbours(
  ops: readonly { logicalId: string; previousState?: ResourceState | undefined }[],
  stateResources: Readonly<Record<string, ResourceState>>
): Map<string, string[]> {
  const keysOf = new Map<string, Set<string>>();
  for (const op of ops) {
    const current = Object.hasOwn(stateResources, op.logicalId)
      ? stateResources[op.logicalId]
      : undefined;
    const keys = [...recordInlinePolicyKeys(current), ...recordInlinePolicyKeys(op.previousState)];
    if (keys.length === 0) continue;
    const set = keysOf.get(op.logicalId) ?? new Set<string>();
    for (const k of keys) set.add(k);
    keysOf.set(op.logicalId, set);
  }
  const neighbours = new Map<string, string[]>();
  const entries = [...keysOf];
  for (const [a, ka] of entries)
    for (const [b, kb] of entries)
      if (a !== b && collide(ka, kb)) neighbours.set(a, [...(neighbours.get(a) ?? []), b]);
  return neighbours;
}

/**
 * Move standalone ops after writers still holding their name, else Cloud Control refuses the
 * re-create.
 */
export function orderInlinePolicyReversals<
  T extends { logicalId: string; previousState?: ResourceState | undefined },
>(replay: readonly T[], stateResources: Readonly<Record<string, ResourceState>>): T[] {
  const current = (op: T): ResourceState | undefined =>
    Object.hasOwn(stateResources, op.logicalId) ? stateResources[op.logicalId] : undefined;
  const isStandalone = (op: T): boolean =>
    [current(op), op.previousState].some(
      (r) => r !== undefined && r !== null && isStandaloneInlinePolicyType(r.resourceType)
    );
  if (!replay.some(isStandalone)) return [...replay];
  const keysOf = new Map<T, Set<string>>();
  for (const op of replay) {
    const keys = [
      ...recordInlinePolicyKeys(current(op)),
      ...recordInlinePolicyKeys(op.previousState),
    ];
    if (keys.length > 0) keysOf.set(op, new Set(keys));
  }
  if (keysOf.size < 2) return [...replay];
  const dependsOn = (a: T, b: T): boolean =>
    [current(a), a.previousState].some(
      (r) => Array.isArray(r?.dependencies) && r.dependencies.includes(b.logicalId)
    );
  const order = [...replay];
  for (const op of [...replay].reverse()) {
    if (!isStandalone(op)) continue;
    const mine = keysOf.get(op);
    if (mine === undefined) continue;
    const at = order.indexOf(op);
    let last = -1;
    for (let j = at + 1; j < order.length; j++) {
      const other = order[j]!;
      const theirs = keysOf.get(other);
      if (dependsOn(op, other) || dependsOn(other, op)) break;
      if (theirs === undefined || isStandalone(other)) continue;
      if (collide(mine, theirs)) last = j;
    }
    if (last < 0) continue;
    order.splice(at, 1);
    order.splice(last, 0, op);
  }
  return order;
}
