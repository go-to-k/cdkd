/**
 * The message needles a failed DELETE is read as "the resource is already
 * gone" by (go-to-k/cdkd#8790). One list for every reader:
 *
 *   - the deploy's DELETE of a removed resource and `cdkd destroy` read a
 *     match as success and drop the state row
 *     (`deployment/already-deleted.ts`);
 *   - Cloud Control's poll marks a failure that matches but is NOT its
 *     resource's not-found (`markNotGoneOnNeedle`), so it must see at least
 *     every needle those readers act on, and the fallback's below.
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

/**
 * The update-failure fallback's needles (`update-in-place/replace-fallback.ts`):
 * reading "gone" there CREATES the replacement beside the old resource, so it
 * keeps its own narrower set (a bare `NotFound`, but neither `NoSuchEntity`
 * nor `No policy found`, which an id or name in an unrelated failure can
 * spell). Never widen it to {@link ALREADY_DELETED_NEEDLES}.
 */
export const REPLACEMENT_FALLBACK_NEEDLES: readonly string[] = [
  'does not exist',
  'not found',
  'NotFound',
];

/** Whether `message` carries one of `needles` ({@link ALREADY_DELETED_NEEDLES} by default). */
export function messageReadsAsAlreadyDeleted(
  message: string,
  needles: readonly string[] = ALREADY_DELETED_NEEDLES
): boolean {
  return needles.some((needle) => message.includes(needle));
}
