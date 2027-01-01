/** Spells a patch by what differs from the live resource, so that Cloud Control takes it. */
import { isDeepStrictEqual } from 'node:util';
import { matchesPathPrefix } from '../../analyzer/drift-normalize.js';
import {
  appliedModel,
  isPlainObject,
  parsePointer,
  toPointer,
  valueAtIndexed,
  type Json,
} from '../cc-patch-model.js';
import type { JsonPatchOp } from '../json-patch-generator.js';

/** `test` makes Cloud Control refuse the whole patch when the live value is another one. */
export type CompactOp = JsonPatchOp | { op: 'test'; path: string; value: unknown };

/** Unicode characters, as Cloud Control counts them. */
export function characterCount(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

const keyOf = (value: unknown): string =>
  JSON.stringify(value, (_, node: unknown) =>
    isPlainObject(node)
      ? Object.fromEntries(Object.entries(node).sort(([a], [b]) => (a < b ? -1 : 1)))
      : node
  );

export interface CompactRules {
  /** The lists whose order AWS does not keep. */
  readonly unordered: readonly string[];
  /** A longer list entry is told by its members up to this length, where no other has the same. */
  readonly longestTest: number;
}

function testsOf(
  at: readonly string[],
  list: readonly unknown[],
  index: number,
  longest: number
): CompactOp[] {
  const entry = list[index];
  const fits = (value: unknown): boolean => JSON.stringify(value).length <= longest;
  const short =
    isPlainObject(entry) && !fits(entry) ? Object.entries(entry).filter(([, v]) => fits(v)) : [];
  const isTold = !list.some(
    (other, i) =>
      i !== index &&
      short.every(([name, v]) => isPlainObject(other) && isDeepStrictEqual(other[name], v))
  );
  return short.length > 0 && isTold
    ? short.map(([name, value]) => ({ op: 'test', path: toPointer([...at, name]), value }))
    : [{ op: 'test', path: toPointer(at), value: entry }];
}

function unorderedListOps(
  at: readonly string[],
  live: unknown[],
  want: unknown[],
  rules: CompactRules
): CompactOp[] {
  const missing = new Map<string, unknown[]>();
  for (const entry of want) {
    const key = keyOf(entry);
    missing.set(key, [...(missing.get(key) ?? []), entry]);
  }
  const removed: CompactOp[] = [];
  live.forEach((entry, index) => {
    if (missing.get(keyOf(entry))?.pop() !== undefined) return;
    const element = [...at, String(index)];
    removed.unshift(...testsOf(element, live, index, rules.longestTest), {
      op: 'remove',
      path: toPointer(element),
    });
  });
  const end = toPointer([...at, '-']);
  const added = [...missing.values()].flat();
  return [...removed, ...added.map((value): CompactOp => ({ op: 'add', path: end, value }))];
}

function orderedListOps(
  at: readonly string[],
  live: unknown[],
  want: unknown[],
  name: string,
  rules: CompactRules
): CompactOp[] {
  let start = 0;
  while (start < Math.min(live.length, want.length) && isDeepStrictEqual(live[start], want[start]))
    start++;
  if (live.length === want.length) {
    return want.flatMap((entry, i) => {
      const element = [...at, String(i)];
      const ops = i < start ? [] : changedOps(element, live[i], entry, name, rules);
      return ops.length === 0 ? [] : [...testsOf(element, live, i, rules.longestTest), ...ops];
    });
  }
  let tail = 0;
  while (
    tail < Math.min(live.length, want.length) - start &&
    isDeepStrictEqual(live[live.length - 1 - tail], want[want.length - 1 - tail])
  )
    tail++;
  const path = (index: number): string => toPointer([...at, String(index)]);
  const tests = (index: number): CompactOp[] =>
    testsOf([...at, String(index)], live, index, rules.longestTest);
  const ops: CompactOp[] = [];
  // An insertion alone names no live entry, so the entry beside it shows a moved list.
  if (live.length - tail === start && live.length > 0)
    ops.push(...tests(Math.min(start, live.length - 1)));
  for (let i = live.length - tail - 1; i >= start; i--)
    ops.push(...tests(i), { op: 'remove', path: path(i) });
  for (let i = start; i < want.length - tail; i++)
    ops.push({ op: 'add', path: path(i), value: want[i] });
  return ops;
}

function changedOps(
  at: readonly string[],
  live: unknown,
  want: unknown,
  /** The path in the schema: `at` without the list indexes. */
  name: string,
  rules: CompactRules
): CompactOp[] {
  if (isDeepStrictEqual(live, want)) return [];
  if (isPlainObject(live) && isPlainObject(want)) {
    return [
      ...Object.keys(live)
        .filter((member) => !Object.hasOwn(want, member))
        .map((member): CompactOp => ({ op: 'remove', path: toPointer([...at, member]) })),
      ...Object.entries(want).flatMap(([member, value]): CompactOp[] =>
        Object.hasOwn(live, member)
          ? changedOps([...at, member], live[member], value, `${name}.${member}`, rules)
          : [{ op: 'add', path: toPointer([...at, member]), value }]
      ),
    ];
  }
  if (Array.isArray(live) && Array.isArray(want)) {
    return matchesPathPrefix(name, rules.unordered)
      ? unorderedListOps(at, live, want, rules)
      : orderedListOps(at, live, want, name, rules);
  }
  return [{ op: 'replace', path: toPointer(at), value: want }];
}

/**
 * A patch with the same result as `patch` on `live`, each op replaced by the changes inside its
 * value where that is shorter.
 */
export function compactPatch(
  live: Json,
  patch: readonly JsonPatchOp[],
  rules: CompactRules
): CompactOp[] {
  const out: CompactOp[] = [];
  let model: Json | undefined = live;
  for (const op of patch) {
    const at = parsePointer(op.path);
    const held = model && at && op.op !== 'remove' ? valueAtIndexed(model, at) : undefined;
    const inside =
      at !== undefined &&
      !/^(\d+|-)$/.test(at.at(-1) ?? '-') &&
      typeof held === 'object' &&
      held !== null
        ? changedOps(at, held, op.value, at.join('.'), rules)
        : undefined;
    if (inside && characterCount(JSON.stringify(inside)) < characterCount(JSON.stringify([op])))
      out.push(...inside);
    else out.push(op);
    model = model && appliedModel(model, [op]);
  }
  return out;
}
