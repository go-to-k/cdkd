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
