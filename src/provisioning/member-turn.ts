import { injectiveKey } from '../state/record-keys.js';
import { KeyedLine } from './keyed-line.js';

const members = new KeyedLine();

/**
 * One write at a time to a member several records may name (a group's user, a queue's policy). A
 * removal looks for a sibling that names it inside its turn: a sibling not yet seen there has not
 * sent its add, which then follows the removal.
 */
export async function inMemberTurn<T>(
  resourceType: string,
  member: string,
  write: () => Promise<T>
): Promise<T> {
  const { ahead, leave } = members.join(new Set([injectiveKey(resourceType, member)]));
  try {
    await ahead;
    return await write();
  } finally {
    leave();
  }
}
