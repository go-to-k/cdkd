import { markNotGone } from './not-gone.js';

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

/**
 * Takes out each name that itself spells a needle: a failure naming the resource `NotFoundHandler`
 * says nothing about it being gone.
 */
export function withoutNeedleNames(
  message: string,
  names: readonly (string | undefined)[],
  needles: readonly string[] = ALREADY_DELETED_NEEDLES
): string {
  return names
    .filter((name) => name !== undefined && messageReadsAsAlreadyDeleted(name, needles))
    .sort((a, b) => b!.length - a!.length)
    .reduce<string>((text, name) => text.replaceAll(name!, ' '), message);
}

/** For a delete failure whose caller already handled the resource itself being gone. */
export function markIfMisreadAsGone<E extends Error>(thrown: E, error: unknown): E {
  const needles = [...ALREADY_DELETED_NEEDLES, ...REPLACEMENT_FALLBACK_NEEDLES];
  // The wrapped message also embeds the logical id, which can spell a needle.
  const texts = [thrown.message, ...(error instanceof Error ? [error.name, error.message] : [])];
  return texts.some((text) => messageReadsAsAlreadyDeleted(text, needles))
    ? markNotGone(thrown)
    : thrown;
}

/** The wording alone: no proof that the resource is gone, only a reason not to send its delete again. */
export function isWordedAsAlreadyDeleted(
  message: string,
  names: readonly (string | undefined)[]
): boolean {
  return messageReadsAsAlreadyDeleted(withoutNeedleNames(message, names));
}
