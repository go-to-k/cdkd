import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

/**
 * update() is replayed by retries, so refusal to remove an already-absent group member counts as
 * success.
 */
const ABSENT_MEMBER_PATTERNS: readonly RegExp[] = [
  /^No Lifecycle Hook found with name '/,
  // DetachTrafficSources answers with the "Target Groups" wording.
  /^Trying to remove .+ that are not part of the group: /,
  /^Notification Topic '[^']*' doesn't exist for '/,
];

export function isAbsentMemberRefusal(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== 'ValidationError') return false;
  return ABSENT_MEMBER_PATTERNS.some((p) => p.test(error.message));
}

export async function removeMembers<T>(
  members: readonly T[],
  remove: (batch: T[]) => Promise<unknown>
): Promise<void> {
  if (members.length === 0) return;
  try {
    await remove([...members]);
    return;
  } catch (error) {
    if (!isAbsentMemberRefusal(error)) throw error;
    if (members.length === 1) return;
  }
  for (const member of members) {
    // go-to-k/cdkd#8837: no removal past --resource-timeout.
    throwIfDeadlineExpired();
    try {
      await remove([member]);
    } catch (error) {
      if (!isAbsentMemberRefusal(error)) throw error;
    }
  }
}
