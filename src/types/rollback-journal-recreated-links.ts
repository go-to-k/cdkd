/**
 * One reversal's re-create: the id it re-created from, the id it made, the identity the
 * create returned and the identity of the copy it re-created. A hint: an older op acts on it only
 * when a live read of `to` answers `identity`.
 */
export interface RecreatedLink {
  from: string;
  to: string;
  identity?: string;
  replacedIdentity?: string;
}

/** By logical id. Unioned, never overwritten: two links from one id are two hops. */
export type RecreatedLinks = Record<string, RecreatedLink[]>;

/**
 * `constructor` and `prototype` are legitimate ids; only the empty string and `__proto__` are
 * refused.
 */
export function safeMoveKey(key: string): boolean {
  return key !== '' && key !== '__proto__';
}

export function isRecreatedLinks(value: unknown): value is RecreatedLinks {
  const text = (v: unknown): boolean => typeof v === 'string' && v !== '';
  const optional = (v: unknown): boolean => v === undefined || text(v);
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.entries(value).every(
      ([logicalId, list]: [string, unknown]) =>
        safeMoveKey(logicalId) &&
        Array.isArray(list) &&
        list.every(
          (link: unknown) =>
            link !== null &&
            typeof link === 'object' &&
            text((link as RecreatedLink).from) &&
            text((link as RecreatedLink).to) &&
            optional((link as RecreatedLink).identity) &&
            optional((link as RecreatedLink).replacedIdentity)
        )
    )
  );
}
