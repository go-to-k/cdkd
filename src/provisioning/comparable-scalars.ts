/**
 * Sibling state records may hold uncoerced scalars: normalize both sides for comparison, never
 * what gets written.
 */

function mapLeaves(value: unknown, leaf: (v: unknown) => unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => mapLeaves(v, leaf));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, mapLeaves(v, leaf)])
    );
  }
  return leaf(value);
}

/** Comparing NUMBER/BOOLEAN members requires applying this to both sides. */
export function scalarText(value: unknown): unknown {
  return mapLeaves(value, (v) => (typeof v === 'number' || typeof v === 'boolean' ? String(v) : v));
}

/** Apply to both sides; it also lowercases strings that spell a boolean. */
export function comparableBag(value: unknown): unknown {
  return mapLeaves(value, (v) => {
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    if (typeof v === 'string' && /^(true|false)$/i.test(v)) return v.toLowerCase();
    return v;
  });
}
