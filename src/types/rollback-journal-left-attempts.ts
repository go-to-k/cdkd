/** A name list, or `'*'`: any name (an attempt's keys: unknown, so no read retires it). */
export type KeysOrAll = string[] | '*';

/**
 * A newer deploy's failed update a rollback left as AWS holds it: names only, no values. The
 * replay of an older segment sends nothing to `physicalId`, and changes nothing it reads, until a
 * read of AWS shows the copy holds its record on `keys`.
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
}

const isName = (id: unknown): id is string => typeof id === 'string' && id !== '';

const isKeysOrAll = (value: unknown): value is KeysOrAll =>
  value === '*' || (Array.isArray(value) && value.every(isName));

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
        isKeysOrAll(e['reads'])
      );
    })
  );
}

/** Whether two entries name the same attempt's copy. */
export const sameAttemptCopy = (a: LeftAttempt, b: LeftAttempt): boolean =>
  a.logicalId === b.logicalId && a.physicalId === b.physicalId && a.resourceType === b.resourceType;

const unionKeys = (a: KeysOrAll, b: KeysOrAll): KeysOrAll =>
  a === '*' || b === '*' ? '*' : [...new Set([...a, ...b])].sort();

/** Every entry of `lists`, one per copy: keys and reads unioned. */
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
    out[at] = {
      ...kept,
      ...(kept.provisionedBy === undefined && entry.provisionedBy === undefined
        ? {}
        : { provisionedBy: kept.provisionedBy ?? entry.provisionedBy }),
      keys: unionKeys(kept.keys, entry.keys),
      reads: unionKeys(kept.reads, entry.reads),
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
