export const RECREATE_MARKER_TAG_KEY = 'cdkd:rollback-recreate';

export function isRecreateMarkerTag(tag: unknown, token: string): boolean {
  const { Key, Value } = (tag ?? {}) as { Key?: unknown; Value?: unknown };
  return Key === RECREATE_MARKER_TAG_KEY && Value === token;
}

/**
 * The marker is cdkd's own and short-lived: neither the record nor its drift baseline names it.
 * `keepsEmpty`: whether the bag names `Tags` without it too.
 */
export function withoutRecreateMarkerTag(
  bag: Record<string, unknown>,
  token: string,
  keepsEmpty: boolean
): Record<string, unknown> {
  const tags = bag['Tags'];
  if (!Array.isArray(tags) || !tags.some((tag) => isRecreateMarkerTag(tag, token))) return bag;
  const { Tags: _marked, ...rest } = bag;
  const kept = tags.filter((tag) => !isRecreateMarkerTag(tag, token));
  return kept.length > 0 || keepsEmpty ? { ...rest, Tags: kept } : rest;
}
