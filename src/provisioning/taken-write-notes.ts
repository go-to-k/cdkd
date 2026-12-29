import { AsyncLocalStorage } from 'node:async_hooks';

const taken = new AsyncLocalStorage<Map<string, unknown>>();

/** Runs a capture's read so that a repeat with the same `notes` sees what the first one took. */
export function withTakenWriteNotes<T>(notes: Map<string, unknown>, read: () => T): T {
  return taken.run(notes, read);
}

/** A repeat must not call `take`: it would consume the notes of a write made meanwhile. */
export function takeOncePerCapture<T>(kind: string, type: string, id: string, take: () => T): T {
  const notes = taken.getStore();
  if (notes === undefined) return take();
  const key = JSON.stringify([kind, type, id]);
  if (!notes.has(key)) notes.set(key, take());
  return notes.get(key) as T;
}
