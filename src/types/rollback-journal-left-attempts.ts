/** A name list, or `'*'`: any name (an attempt's keys: unknown, so no read retires it). */
export type KeysOrAll = string[] | '*';

/**
 * A newer deploy's failed update a rollback left as AWS holds it. The replay of an older segment
 * holds a write to `physicalId`, or to what it reads, only where a read of AWS shows the copy holds
 * what the attempt sent.
 */
export interface LeftAttempt {
  logicalId: string;
  physicalId: string;
  resourceType: string;
  /** Not validated on parse: only `'cc-api'` routes a read through Cloud Control. */
  provisionedBy?: 'sdk' | 'cc-api';
  /** The keys the attempt may have sent. */
  keys: KeysOrAll;
  /** The logical ids its template read. */
  reads: KeysOrAll;
  /**
   * What each attempt sent on `keys`, one bag per attempt, as its journaled `attemptedProperties` spells
   * it (secrets masked). Absent: no attempt's values are known, so no read proves one landed.
   */
  sent?: Record<string, unknown>[];
}

const isName = (id: unknown): id is string => typeof id === 'string' && id !== '';

const isKeysOrAll = (value: unknown): value is KeysOrAll =>
  value === '*' || (Array.isArray(value) && value.every(isName));

const isBag = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function isLeftAttempts(value: unknown): value is LeftAttempt[] {
  return (
    Array.isArray(value) &&
    value.every((entry: unknown) => {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return false;
      const e = entry as Record<string, unknown>;
      return (
        isName(e['logicalId']) &&
        isName(e['physicalId']) &&
        isName(e['resourceType']) &&
        isKeysOrAll(e['keys']) &&
        isKeysOrAll(e['reads']) &&
        (e['sent'] === undefined || (Array.isArray(e['sent']) && e['sent'].every(isBag)))
      );
    })
  );
}

/** Whether two entries name the same attempt's copy. */
export const sameAttemptCopy = (a: LeftAttempt, b: LeftAttempt): boolean =>
  a.logicalId === b.logicalId && a.physicalId === b.physicalId && a.resourceType === b.resourceType;

const unionKeys = (a: KeysOrAll, b: KeysOrAll): KeysOrAll =>
  a === '*' || b === '*' ? '*' : [...new Set([...a, ...b])].sort();

/** Each distinct attempt's values once, in the order first seen; absent when either side has none. */
function unionSent(
  a: Record<string, unknown>[] | undefined,
  b: Record<string, unknown>[] | undefined
): Record<string, unknown>[] | undefined {
  // An entry with no values had an attempt no one knows: the union knows none either.
  if (a === undefined || b === undefined || a.length === 0 || b.length === 0) return undefined;
  const out: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const bag of [...(a ?? []), ...(b ?? [])]) {
    const key = JSON.stringify(bag);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(bag);
  }
  return out.length > 0 ? out : undefined;
}

/** Every entry of `lists`, one per copy: keys, reads and the attempts' values unioned. */
export function mergeLeftAttempts(...lists: (readonly LeftAttempt[] | undefined)[]): LeftAttempt[] {
  const out: LeftAttempt[] = [];
  for (const entry of lists.flatMap((list) => list ?? [])) {
    const at = out.findIndex((kept) => sameAttemptCopy(kept, entry));
    if (at < 0) {
      out.push({
        ...entry,
        keys: entry.keys === '*' ? '*' : [...entry.keys].sort(),
        reads: entry.reads === '*' ? '*' : [...entry.reads].sort(),
      });
      continue;
    }
    const kept = out[at]!;
    const sent = unionSent(kept.sent, entry.sent);
    const { sent: _sent, ...rest } = kept;
    out[at] = {
      ...rest,
      ...(kept.provisionedBy === undefined && entry.provisionedBy === undefined
        ? {}
        : { provisionedBy: kept.provisionedBy ?? entry.provisionedBy }),
      keys: unionKeys(kept.keys, entry.keys),
      reads: unionKeys(kept.reads, entry.reads),
      ...(sent !== undefined && { sent }),
    };
  }
  return out;
}

/** Sets `segment.leftAttempts` to `entries`, absent when none. */
export function setLeftAttempts(
  segment: { leftAttempts?: LeftAttempt[] },
  entries: readonly LeftAttempt[]
): void {
  if (entries.length > 0) segment.leftAttempts = [...entries];
  else delete segment.leftAttempts;
}
