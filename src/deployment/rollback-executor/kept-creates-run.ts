import { AsyncLocalStorage } from 'node:async_hooks';

/** Per stack record name: the logical ids a rollback replay kept in state on the failed deploy's copy. */
export type KeptCreatesRun = Map<string, Set<string>>;

const storage = new AsyncLocalStorage<KeptCreatesRun>();

/**
 * One map per rollback run, nested children included: a segment replayed later reads what every
 * newer segment kept. An enclosing run's map is reused.
 */
export function withKeptCreatesRun<T>(fn: (run: KeptCreatesRun) => T): T {
  const bound = storage.getStore();
  if (bound !== undefined) return fn(bound);
  const run: KeptCreatesRun = new Map();
  return storage.run(run, () => fn(run));
}

/** Empty when no run is bound. */
export function keptCreatesRunSoFar(): KeptCreatesRun {
  return storage.getStore() ?? new Map();
}

/** A fresh set when no run is bound. */
export function keptCreatesFor(recordName: string): Set<string> {
  const run = storage.getStore();
  if (run === undefined) return new Set();
  let kept = run.get(recordName);
  if (kept === undefined) run.set(recordName, (kept = new Set()));
  return kept;
}

export function addKeptCreates(
  run: KeptCreatesRun,
  journaled: Readonly<Record<string, readonly string[]>> | undefined
): void {
  for (const [recordName, ids] of Object.entries(journaled ?? {})) {
    const kept = run.get(recordName) ?? new Set<string>();
    for (const id of ids) kept.add(id);
    run.set(recordName, kept);
  }
}

/** Into the current run's map, if one is bound. */
export function noteJournaledKeptCreates(
  journaled: Readonly<Record<string, readonly string[]>> | undefined
): void {
  const run = storage.getStore();
  if (run !== undefined) addKeptCreates(run, journaled);
}

export function keptCreatesRecord(run: KeptCreatesRun): Record<string, string[]> {
  return Object.fromEntries(
    [...run].filter(([, ids]) => ids.size > 0).map(([name, ids]) => [name, [...ids].sort()])
  );
}

/** A stack record's and its nested descendants' sets in the bound run. */
export function keptCreatesUnder(recordName: string): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(keptCreatesRecord(keptCreatesRunSoFar())).filter(
      ([name]) => name === recordName || name.startsWith(`${recordName}~`)
    )
  );
}

/** Undefined when every source is empty. */
export function unionKeptCreates(
  ...sources: (Readonly<Record<string, Iterable<string>>> | undefined)[]
): Record<string, string[]> | undefined {
  const merged = new Map<string, Set<string>>();
  for (const source of sources) {
    for (const [recordName, ids] of Object.entries(source ?? {})) {
      const into = merged.get(recordName) ?? new Set<string>();
      for (const id of ids) into.add(id);
      if (into.size > 0) merged.set(recordName, into);
    }
  }
  if (merged.size === 0) return undefined;
  return Object.fromEntries([...merged].map(([name, ids]) => [name, [...ids].sort()]));
}

/**
 * The journal's `dropRollbackJournalSegments` in memory: a dropped segment's kept creates move to
 * the nearest older segment left.
 */
export function withoutSegmentsCarryingKeptCreates<
  T extends { keptCreates?: Record<string, string[]> },
>(segments: readonly T[], drop: (segment: T) => boolean): T[] {
  const kept: T[] = [];
  for (const segment of segments) {
    if (!drop(segment)) {
      kept.push(segment);
      continue;
    }
    const older = kept[kept.length - 1];
    const merged = older && unionKeptCreates(older.keptCreates, segment.keptCreates);
    if (older && merged) kept[kept.length - 1] = { ...older, keptCreates: merged };
  }
  return kept;
}
