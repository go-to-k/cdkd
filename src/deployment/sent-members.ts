import { policyContentKey } from '../provisioning/policy-document-content.js';

type Bag = Readonly<Record<string, unknown>>;
const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const ENTRY_NAMES = ['IndexName', 'Region'] as const;
const entryName = (entry: unknown): string | undefined => {
  if (!isBag(entry)) return undefined;
  const key = ENTRY_NAMES.find((name) => typeof entry[name] === 'string');
  return key === undefined ? undefined : `${key}=${String(entry[key])}`;
};

/**
 * The record with the members failed updates added to its maps and named entries, for a read that
 * shows only declared members. A top-level entry only an update named stays out: another tool may own it.
 */
export function withSentMembers(
  recorded: Bag,
  sent: readonly Bag[],
  names: Iterable<string>
): Record<string, unknown> {
  const merge = (held: unknown, other: unknown, top: boolean): unknown => {
    if (Array.isArray(held) && Array.isArray(other)) {
      const list = held as unknown[];
      const added = other as unknown[];
      if (![...list, ...added].every((entry) => entryName(entry) !== undefined)) return held;
      const merged = list.map((entry) => {
        const match = added.find((o) => entryName(o) === entryName(entry));
        return match === undefined ? entry : merge(entry, match, false);
      });
      const known = new Set(list.map(entryName));
      return top ? merged : [...merged, ...added.filter((o) => !known.has(entryName(o)))];
    }
    if (!isBag(held) || !isBag(other)) return held;
    const out: Record<string, unknown> = { ...held };
    for (const [key, value] of Object.entries(other)) {
      // Some reads take tags from the record, so a planned tag would look like one AWS holds.
      if (key === 'Tags') continue;
      out[key] = out[key] === undefined ? value : merge(out[key], value, false);
    }
    return out;
  };
  const out: Record<string, unknown> = { ...recorded };
  for (const name of names) {
    for (const bag of sent) out[name] = merge(out[name], bag[name], true);
  }
  return out;
}

/** Whether AWS holds what was sent; what it adds beside does not count. */
function holds(live: unknown, sent: unknown): boolean {
  if (policyContentKey(live) === policyContentKey(sent)) return true;
  if (Array.isArray(live) && Array.isArray(sent)) {
    return live.length === sent.length && sent.every((entry, i) => holds(live[i], entry));
  }
  if (!isBag(live) || !isBag(sent)) return false;
  return Object.keys(sent).every((key) => holds(live[key], sent[key]));
}

/**
 * The read without the members only a failed update named and AWS holds at another value: AWS may
 * have refused that update's write, so another tool may have set them. `foreign` gets their paths.
 */
export function withoutForeignMembers(
  live: Bag,
  recorded: Bag,
  sent: readonly Bag[],
  names: Iterable<string>,
  foreign: string[]
): Record<string, unknown> {
  const walk = (
    held: unknown,
    known: unknown,
    attempts: readonly unknown[],
    path: string,
    top: boolean
  ): unknown => {
    if (Array.isArray(held) && Array.isArray(known)) {
      const find = (list: unknown, name: string): unknown =>
        Array.isArray(list)
          ? (list as unknown[]).find((entry) => entryName(entry) === name)
          : undefined;
      return (held as unknown[]).flatMap((entry) => {
        const name = entryName(entry);
        if (name === undefined) return [entry];
        const own = find(known, name);
        const tried = attempts.map((list) => find(list, name)).filter((e) => e !== undefined);
        if (own !== undefined) return [walk(entry, own, tried, `${path}[${name}]`, false)];
        if (top || tried.length === 0 || tried.some((e) => holds(entry, e))) return [entry];
        foreign.push(`${path}[${name}]`);
        return [];
      });
    }
    if (!isBag(held) || !isBag(known)) return held;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(held)) {
      const tried = attempts.flatMap((bag) =>
        isBag(bag) && bag[key] !== undefined ? [bag[key]] : []
      );
      const at = `${path}.${key}`;
      if (known[key] !== undefined) out[key] = walk(value, known[key], tried, at, false);
      else if (tried.length === 0 || tried.some((e) => holds(value, e))) out[key] = value;
      else foreign.push(at);
    }
    return out;
  };
  const out: Record<string, unknown> = { ...live };
  for (const name of names) {
    if (out[name] === undefined || recorded[name] === undefined) continue;
    const attempts = sent.flatMap((bag) => (bag[name] === undefined ? [] : [bag[name]]));
    out[name] = walk(out[name], recorded[name], attempts, name, true);
  }
  return out;
}
