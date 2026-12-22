/**
 * These create APIs can return an existing same-named resource; only `free` licenses cleanup, and
 * a failed lookup is `unknown`, never `free`.
 */
export type NameHeldBefore = 'free' | 'held' | 'unknown';

/** `isAbsent` must match ONLY the service's own not-found answer. */
export async function nameHeldBefore(
  lookup: () => Promise<boolean>,
  isAbsent: (error: unknown) => boolean
): Promise<NameHeldBefore> {
  try {
    return (await lookup()) ? 'held' : 'free';
  } catch (error) {
    return isAbsent(error) ? 'free' : 'unknown';
  }
}

export function hasErrorName(error: unknown, names: readonly string[]): boolean {
  if (error === null || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  return typeof name === 'string' && names.includes(name);
}

export function skippedCleanupText(
  heldBefore: Exclude<NameHeldBefore, 'free'>,
  what: string,
  command: string
): string {
  return heldBefore === 'held'
    ? `${what} already existed before this create attempt (it may be an earlier attempt of ` +
        `this same deploy, an earlier failed deploy, or another stack's or someone else's ` +
        `resource), and the create handed it back, so cdkd did not delete it after the wiring ` +
        `failure; this deploy may have changed its configuration. A resource under a ` +
        `cdkd-generated name is adopted by the next deploy if its create-time settings are ` +
        `unchanged, so it needs no action if it is this stack's. Delete it only after confirming ` +
        `from its tags and creation time that no one else uses it: ${command}`
    : `cdkd could not tell whether this create made ${what} (the lookup before the create did ` +
        `not answer), so it was not deleted after the wiring failure. If this deploy created it, ` +
        `delete it before the next deploy: ${command}`;
}
