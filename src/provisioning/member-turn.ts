import { throwIfDeadlineExpired } from '../deployment/resource-deadline.js';
import { isAmbiguousOutcomeError } from '../deployment/retryable-errors/transient.js';
import { getStackRecords } from '../deployment/stack-records-scope.js';
import { injectiveKey } from '../state/record-keys.js';
import { KeyedLine } from './keyed-line.js';

const members = new KeyedLine();

/** By the run's shared map of waits: the writes each record sent to a member. */
const written = new WeakMap<object, Set<string>>();

/**
 * One write at a time to a member several records may name (a group's user, a queue's policy).
 * `writer` names the record whose write puts the member there: a removal that finds no such write
 * in its turn may go ahead, since the write then follows it.
 */
export async function inMemberTurn<T>(
  resourceType: string,
  member: string,
  write: () => Promise<T>,
  writer?: string
): Promise<T> {
  const { ahead, leave } = members.join(new Set([injectiveKey(resourceType, member)]));
  try {
    await ahead;
    throwIfDeadlineExpired();
    const run = getStackRecords()?.waiting;
    if (writer === undefined || run === undefined) return await write();
    let sent = written.get(run);
    if (sent === undefined) written.set(run, (sent = new Set()));
    const key = injectiveKey(resourceType, member, writer);
    const before = sent.has(key);
    sent.add(key);
    try {
      return await write();
    } catch (error) {
      if (!before && !isAmbiguousOutcomeError(error)) sent.delete(key);
      throw error;
    }
  } finally {
    leave();
  }
}

export function memberWrittenBy(resourceType: string, member: string, writer: string): boolean {
  const run = getStackRecords()?.waiting;
  return (
    run !== undefined && written.get(run)?.has(injectiveKey(resourceType, member, writer)) === true
  );
}
