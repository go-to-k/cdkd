import { AsyncLocalStorage } from 'node:async_hooks';

interface Regenerated {
  addresses: Set<string>;
  /** Grows on every note: a secret regenerated twice leaves `addresses` unchanged. */
  revision: number;
  /** Failed updates of such secrets whose revert failed: a later one generates another value. */
  unrestored: Set<string>;
  /** Those this process regenerated, each with the revision of its last time. */
  now: Map<string, number>;
}

const storage = new AsyncLocalStorage<Regenerated>();

/**
 * One set of secret addresses per rollback run, nested children included: every restore after a
 * secret was regenerated must send its current value, whichever pass or segment does it.
 */
export function withRegeneratedSecrets<T>(fn: () => T, seed: Iterable<string> = []): T {
  if (storage.getStore() !== undefined) {
    noteRegeneratedSecrets(seed);
    return fn();
  }
  return storage.run(
    { addresses: new Set(seed), revision: 0, unrestored: new Set(), now: new Map() },
    fn
  );
}

export function regeneratedSecretsSoFar(): ReadonlySet<string> {
  return storage.getStore()?.addresses ?? new Set();
}

export function regeneratedRevision(): number {
  return storage.getStore()?.revision ?? 0;
}

export function noteRegeneratedSecrets(addresses: Iterable<string>): void {
  const current = storage.getStore();
  if (current === undefined) return;
  const noted = [...addresses];
  if (noted.length > 0) current.revision++;
  for (const address of noted) {
    current.addresses.add(address);
    current.unrestored.delete(address);
  }
}

export function unrestoredSecretsSoFar(): ReadonlySet<string> {
  return storage.getStore()?.unrestored ?? new Set();
}

export function noteUnrestoredSecrets(addresses: Iterable<string>): void {
  for (const address of addresses) storage.getStore()?.unrestored.add(address);
}

/** By this process, after `revision`. */
export function secretsRegeneratedSince(revision: number): ReadonlySet<string> {
  const now = [...(storage.getStore()?.now ?? [])];
  return new Set(now.filter(([, at]) => at > revision).map(([address]) => address));
}

export function noteRegeneratedNow(addresses: Iterable<string>): void {
  const noted = [...addresses];
  noteRegeneratedSecrets(noted);
  for (const address of noted) storage.getStore()?.now.set(address, regeneratedRevision());
}
