import { isPlainObject } from '../secret-redaction/rules.js';

export const RECREATE_MARKER_TAG_KEY = 'cdkd:rollback-recreate';

export function isRecreateMarkerTag(tag: unknown, token: string): boolean {
  const { Key, Value } = (tag ?? {}) as { Key?: unknown; Value?: unknown };
  return Key === RECREATE_MARKER_TAG_KEY && Value === token;
}

/**
 * The marker is cdkd's own and short-lived: neither the record nor its drift baseline names it.
 * `unmarked` says which emptied `Tags` to drop; without it, as for an AWS read, all are kept.
 */
export function withoutRecreateMarkerTag(
  bag: Record<string, unknown>,
  token: string,
  unmarked?: Record<string, unknown>
): Record<string, unknown> {
  const replicas = bag['Replicas'];
  if (!Array.isArray(replicas)) return withoutOwnTag(bag, token, unmarked);
  const before = Array.isArray(unmarked?.['Replicas']) ? unmarked['Replicas'] : [];
  const stripped = replicas.map((replica: unknown) => {
    if (!isPlainObject(replica)) return replica;
    const same: unknown = before.find(
      (entry) => isPlainObject(entry) && entry['Region'] === replica['Region']
    );
    return withoutOwnTag(
      replica,
      token,
      unmarked === undefined ? undefined : isPlainObject(same) ? same : {}
    );
  });
  return stripped.some((replica, i) => replica !== replicas[i])
    ? { ...withoutOwnTag(bag, token, unmarked), Replicas: stripped }
    : withoutOwnTag(bag, token, unmarked);
}

function withoutOwnTag(
  bag: Record<string, unknown>,
  token: string,
  unmarked: Record<string, unknown> | undefined
): Record<string, unknown> {
  const tags = bag['Tags'];
  if (!Array.isArray(tags) || !tags.some((tag) => isRecreateMarkerTag(tag, token))) return bag;
  const { Tags: _marked, ...rest } = bag;
  const kept = tags.filter((tag) => !isRecreateMarkerTag(tag, token));
  const keepsEmpty = unmarked === undefined || Object.hasOwn(unmarked, 'Tags');
  return kept.length > 0 || keepsEmpty ? { ...rest, Tags: kept } : rest;
}
