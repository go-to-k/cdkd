/**
 * An unread attribute is absent, never `''` or an `undefined` key; an `''` AWS itself returned is
 * kept.
 */

export function definedAttributes(entries: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined || value === null) continue;
    out[key] = value;
  }
  return out;
}

export function stringifyIfAssigned(value: number | string | undefined | null): string | undefined {
  if (value === undefined || value === null) return undefined;
  return String(value);
}
