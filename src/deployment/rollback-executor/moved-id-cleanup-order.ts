import type { MovedIdCleanup } from './replay-moved-id-cleanup.js';

// A reader's own moved-off copy goes first, so the id it read is no longer kept for it.
export function dependentsFirst(entries: readonly MovedIdCleanup[]): MovedIdCleanup[] {
  const out: MovedIdCleanup[] = [];
  let left = [...entries];
  while (left.length > 0) {
    const ready = left.filter(
      (entry) =>
        !left.some(
          (other) =>
            other !== entry &&
            Array.isArray(other.sent.dependencies) &&
            other.sent.dependencies.includes(entry.logicalId)
        )
    );
    const take = ready.length > 0 ? ready : [left[0]!];
    out.push(...take);
    left = left.filter((entry) => !take.includes(entry));
  }
  return out;
}
