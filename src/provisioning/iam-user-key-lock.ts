import { AsyncLocalStorage } from 'node:async_hooks';

const tails = new Map<string, Promise<void>>();
const holding = new AsyncLocalStorage<ReadonlySet<string>>();
// Key id -> lower-cased user name.
const created = new Map<string, string>();
const unsettledUserDeletes = new Set<string>();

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

/** An access key this process created: a user delete treats it as recorded, listed or not. */
export function noteCreatedAccessKey(keyId: string, userName: string): void {
  created.set(keyId, userName.toLowerCase());
}

/** Keys this process created for `userName` and has not seen deleted: IAM's listing may lag them. */
export function createdAccessKeysOf(userName: string): string[] {
  const name = userName.toLowerCase();
  return [...created].filter(([, user]) => user === name).map(([id]) => id);
}

/** A user delete Cloud Control accepted but cdkd stopped waiting for: it may still strip keys. */
export function noteUnsettledUserDelete(userName: string): void {
  unsettledUserDeletes.add(userName.toLowerCase());
}

const userDeleteRequest = new AsyncLocalStorage<{ mayRun: boolean }>();

/**
 * Runs a Cloud Control user delete: any exit while a request it sent may still be running notes the
 * delete unsettled, so a later key create of the user refuses.
 */
export async function trackCloudControlUserDelete<T>(
  userName: string,
  fn: () => Promise<T>
): Promise<T> {
  const request = { mayRun: false };
  try {
    return await userDeleteRequest.run(request, fn);
  } finally {
    if (request.mayRun) noteUnsettledUserDelete(userName);
  }
}

/** Whether a Cloud Control user delete runs under its user's lock and request tracking. */
export function userDeleteTracked(userName: string): boolean {
  return (
    userDeleteRequest.getStore() !== undefined &&
    holding.getStore()?.has(userName.toLowerCase()) === true
  );
}

/** Before a DeleteResource send: from here until a terminal answer, the handler may be running. */
export function userDeleteRequestMayRun(mayRun = true): boolean {
  const request = userDeleteRequest.getStore();
  if (request === undefined) return false;
  const before = request.mayRun;
  request.mayRun = mayRun;
  return before;
}

export function userDeleteUnsettled(userName: string): boolean {
  return unsettledUserDeletes.has(userName.toLowerCase());
}

/** Called once a key is deleted or proven gone: a lagging listing of it must not refuse a user delete. */
export function forgetCreatedAccessKey(keyId: string): void {
  created.delete(keyId);
}

export function createdAccessKeyHere(keyId: string): boolean {
  return created.has(keyId);
}
