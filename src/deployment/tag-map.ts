/** Tag values by key, from a list or a map. A value that is neither is `undefined`. */
export function tagMap(value: unknown): Map<string, unknown> | undefined {
  if (value === undefined || value === null) return new Map();
  if (Array.isArray(value)) {
    const map = new Map<string, unknown>();
    for (const entry of value) {
      if (entry === null || typeof entry !== 'object') return undefined;
      const { Key, Value } = entry as { Key?: unknown; Value?: unknown };
      if (typeof Key !== 'string') return undefined;
      map.set(Key, Value);
    }
    return map;
  }
  if (typeof value === 'object') return new Map(Object.entries(value as Record<string, unknown>));
  return undefined;
}
