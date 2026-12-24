import { tagMap } from './expected-baseline.js';

/**
 * A read right after an update can still hold the tags the update removed. As the baseline they
 * would be drift once AWS drops them, and `drift --revert` would bring them back. A tag no template
 * declared stays: it was added outside cdkd.
 */
export function withoutDroppedTags(
  read: Record<string, unknown>,
  before: readonly (Readonly<Record<string, unknown>> | undefined)[],
  after: Readonly<Record<string, unknown>> | undefined
): Record<string, unknown> {
  const live = read['Tags'];
  const kept = tagMap(after?.['Tags']);
  if (typeof live !== 'object' || live === null || kept === undefined) return read;
  const dropped = new Set(
    before.flatMap((bag) => [...(tagMap(bag?.['Tags'])?.keys() ?? [])]).filter((k) => !kept.has(k))
  );
  const Tags = Array.isArray(live)
    ? live.filter((tag) => !dropped.has((tag as { Key?: unknown } | null)?.Key as string))
    : Object.fromEntries(Object.entries(live).filter(([key]) => !dropped.has(key)));
  return Object.keys(Tags).length === Object.keys(live).length ? read : { ...read, Tags };
}
