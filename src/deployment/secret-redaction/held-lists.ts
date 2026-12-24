import {
  type RecordedSecretValues,
  intrinsicLeafResolutionOf,
  leafResolutionBags,
} from './pairs.js';
import { takenIfBranchOf } from './resolver-outcomes.js';

export interface HeldListItem {
  readonly resolved: unknown;
  /** What state stores for `resolved`: its secret references as text. */
  readonly persisted: unknown;
}

const heldLists = new WeakMap<RecordedSecretValues, WeakMap<object, readonly HeldListItem[]>>();

/** Per member, since searching a list for a secret cannot tell a short one from other text. */
export function recordHeldList(
  secrets: RecordedSecretValues,
  source: object,
  items: readonly HeldListItem[]
): void {
  let lists = heldLists.get(secrets);
  if (lists === undefined) heldLists.set(secrets, (lists = new WeakMap()));
  lists.set(source, items);
}

function heldListOf(
  secrets: RecordedSecretValues,
  source: object
): readonly HeldListItem[] | undefined {
  for (const bag of leafResolutionBags(secrets)) {
    const items = heldLists.get(bag)?.get(source);
    if (items !== undefined) return items;
  }
  return undefined;
}

export function persistedHeldList(
  bag: readonly unknown[],
  source: unknown,
  secrets: RecordedSecretValues
): unknown[] | undefined {
  if (source === null || typeof source !== 'object') return undefined;
  const items = heldListOf(secrets, source);
  if (items === undefined) {
    const branch = (source as Record<string, unknown>)['Fn::If'];
    const taken = takenIfBranchOf(secrets, source);
    return Array.isArray(branch) && taken !== undefined
      ? persistedHeldList(bag, taken ? branch[1] : branch[2], secrets)
      : undefined;
  }
  if (items.length !== bag.length || items.some((item, i) => item.resolved !== bag[i])) {
    return undefined;
  }
  return items.map((item) => item.persisted);
}

/** The node's own result carried the reference whole, so it is that text and not a derivation. */
export function carriesHeldReference(source: object, secrets: RecordedSecretValues): boolean {
  return (
    heldListOf(secrets, source) !== undefined ||
    intrinsicLeafResolutionOf(secrets, source)?.complete === true
  );
}
