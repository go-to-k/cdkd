import { AsyncLocalStorage } from 'node:async_hooks';

const tails = new Map<string, Promise<void>>();
const holding = new AsyncLocalStorage<ReadonlySet<string>>();
const created = new Set<string>();

/**
 * Runs `fn` alone among this process's access key creates and user deletes for `userName`: a user
 * delete strips every key its listing missed, so no stack of the run may create one meanwhile.
 * Re-entrant within one async chain.
 */
export async function withIamUserKeyLock<T>(userName: string, fn: () => Promise<T>): Promise<T> {
  // IAM user names are case-insensitive.
  const name = userName.toLowerCase();
  const held = holding.getStore();
  if (held?.has(name)) return fn();
  const before = tails.get(name) ?? Promise.resolve();
  let release!: () => void;
  const tail = before.then(() => new Promise<void>((resolve) => (release = resolve)));
  tails.set(name, tail);
  await before;
  try {
    return await holding.run(new Set([...(held ?? []), name]), fn);
  } finally {
    // Assigned by `tail`'s reaction, which runs before the await above resumes.
    release();
    if (tails.get(name) === tail) tails.delete(name);
  }
}

/** An access key this process created: a user delete treats it as recorded. */
export function noteCreatedAccessKey(keyId: string): void {
  created.add(keyId);
}

/** Called once a key is deleted or proven gone: a lagging listing of it must not refuse a user delete. */
export function forgetCreatedAccessKey(keyId: string): void {
  created.delete(keyId);
}

export function createdAccessKeyHere(keyId: string): boolean {
  return created.has(keyId);
}
