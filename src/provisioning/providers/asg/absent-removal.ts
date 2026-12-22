import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

/**
 * Removals of a group's list members that tolerate a member already gone.
 *
 * `update()` runs under the engine's `withRetry`, which replays the WHOLE
 * update: a hook, notification topic, load balancer, target group or traffic
 * source the first attempt already removed is removed again, and Auto Scaling
 * refuses that with a ValidationError rather than succeeding. Each wording
 * below was measured against a throwaway group (us-east-1, 2026-12-11) for a
 * member the group does not have (go-to-k/cdkd#8049). The goal state, "the
 * member is not on the group", already holds, so the refusal is success.
 *
 * `DeleteTags` and `DisableMetricsCollection` succeed on an absent member and
 * need none of this.
 */
const ABSENT_MEMBER_PATTERNS: readonly RegExp[] = [
  // DeleteLifecycleHook: "No Lifecycle Hook found with name '<name>' for group '<group>'"
  /^No Lifecycle Hook found with name '/,
  // DetachLoadBalancers / DetachLoadBalancerTargetGroups / DetachTrafficSources:
  // "Trying to remove Load Balancers that are not part of the group: <names>",
  // "Trying to remove Target Groups that are not part of the group: <arns>"
  // (DetachTrafficSources answers with the Target Groups wording).
  /^Trying to remove .+ that are not part of the group: /,
  // DeleteNotificationConfiguration:
  // "Notification Topic '<arn>' doesn't exist for '<account>'"
  /^Notification Topic '[^']*' doesn't exist for '/,
];

/** True when Auto Scaling refused a removal because the member is not on the group. */
export function isAbsentMemberRefusal(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== 'ValidationError') return false;
  return ABSENT_MEMBER_PATTERNS.some((p) => p.test(error.message));
}

/**
 * Send `remove(members)`; on an absent-member refusal of a batch, remove each
 * member alone so the ones still attached are removed and only the absent
 * ones are skipped. Any other failure propagates unchanged.
 */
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
