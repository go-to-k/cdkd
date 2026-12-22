/**
 * Widening this list reads more failures as already deleted: a false positive drops a live
 * resource from state.
 */
export const ALREADY_DELETED_NEEDLES: readonly string[] = [
  'does not exist',
  'not found',
  'No policy found',
  'NoSuchEntity',
  'NotFoundException',
];

/**
 * Narrower on purpose: a false "gone" here creates a duplicate resource. Never widen to
 * ALREADY_DELETED_NEEDLES.
 */
export const REPLACEMENT_FALLBACK_NEEDLES: readonly string[] = [
  'does not exist',
  'not found',
  'NotFound',
];

export function messageReadsAsAlreadyDeleted(
  message: string,
  needles: readonly string[] = ALREADY_DELETED_NEEDLES
): boolean {
  return needles.some((needle) => message.includes(needle));
}
