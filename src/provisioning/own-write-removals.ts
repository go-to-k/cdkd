/**
 * Notes hold identities only, never policy documents or rule descriptions; in memory only, never
 * logged or persisted.
 */

import { takeOncePerCapture } from './taken-write-notes.js';

export type OwnWriteRemovals = ReadonlyMap<string, ReadonlySet<string>>;

const removals = new Map<string, Map<string, Map<string, Set<string>>>>();

/** Call only after the removal call succeeds (a tolerated "not found" included). */
export function recordOwnWriteRemoval(
  resourceType: string,
  id: string,
  memberKey: string,
  identity: string
): void {
  let byId = removals.get(resourceType);
  if (byId === undefined) {
    byId = new Map();
    removals.set(resourceType, byId);
  }
  let byMember = byId.get(id);
  if (byMember === undefined) {
    byMember = new Map();
    byId.set(id, byMember);
  }
  let entries = byMember.get(memberKey);
  if (entries === undefined) {
    entries = new Set();
    byMember.set(memberKey, entries);
  }
  entries.add(identity);
}

export function peekOwnWriteRemovals(
  resourceType: string,
  id: string
): OwnWriteRemovals | undefined {
  return removals.get(resourceType)?.get(id);
}

/** The capture must take these before its first await, or a concurrent rollback's notes mix in. */
export function takeOwnWriteRemovals(
  resourceType: string,
  id: string
): OwnWriteRemovals | undefined {
  return takeOncePerCapture('removals', resourceType, id, () => {
    const byId = removals.get(resourceType);
    const noted = byId?.get(id);
    byId?.delete(id);
    return noted;
  });
}

export function restoreOwnWriteRemovals(
  resourceType: string,
  id: string,
  noted: OwnWriteRemovals
): void {
  for (const [memberKey, identities] of noted) {
    for (const identity of identities) recordOwnWriteRemoval(resourceType, id, memberKey, identity);
  }
}

/** Each update must call this before any write. */
export function clearOwnWriteRemovals(resourceType: string, id: string): void {
  removals.get(resourceType)?.delete(id);
}
