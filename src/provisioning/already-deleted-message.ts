/**
 * The message needles a failed DELETE is read as "the resource is already
 * gone" by (go-to-k/cdkd#8790). One list for every reader:
 *
 *   - the deploy's DELETE of a removed resource and `cdkd destroy` read a
 *     match as success and drop the state row
 *     (`deployment/already-deleted.ts`);
 *   - Cloud Control's poll marks a failure that matches but is NOT its
 *     resource's not-found (`markNotGoneOnNeedle`), so it must see at least
 *     every needle those readers act on.
 *
 * Widening the list reads more failures as gone: a false positive drops a
 * live resource from state. LEAF: no imports.
 */
export const ALREADY_DELETED_NEEDLES: readonly string[] = [
  'does not exist',
  'not found',
  'No policy found',
  'NoSuchEntity',
  'NotFoundException',
];

/** Whether `message` carries a needle {@link ALREADY_DELETED_NEEDLES} lists. */
export function messageReadsAsAlreadyDeleted(message: string): boolean {
  return ALREADY_DELETED_NEEDLES.some((needle) => message.includes(needle));
}
