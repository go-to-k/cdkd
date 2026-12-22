import { Document, Scalar, isScalar, parse, stringify, visit } from 'yaml';

/**
 * Emit `core`, not `yaml-1.1`: 1.1's merge tag discards forced quotes on `<<`. Keep both readers:
 * `core` is inert now but guards against an emit schema change.
 */
const EMIT_OPTIONS = { schema: 'core', lineWidth: 0, aliasDuplicateObjects: false } as const;
const READER_SCHEMAS = ['yaml-1.1', 'core'] as const;

/**
 * `silent` keeps probe parses from warning on stderr; toJS-time errors (the `<<` merge) still
 * throw.
 */
const READER_OPTIONS = { logLevel: 'silent' } as const;

function memoize(fn: (value: string) => boolean): (value: string) => boolean {
  const cache = new Map<string, boolean>();
  return (value: string): boolean => {
    const hit = cache.get(value);
    if (hit !== undefined) return hit;
    const result = fn(value);
    cache.set(value, result);
    return result;
  };
}

const valueRoundTripsPlain = memoize((value: string): boolean => {
  const emitted = stringify(value, EMIT_OPTIONS);
  return READER_SCHEMAS.every((schema) => {
    try {
      return parse(emitted, { schema, ...READER_OPTIONS }) === value;
    } catch {
      return false;
    }
  });
});

const keyRoundTripsPlain = memoize((key: string): boolean => {
  const probe = 'cdkd-probe';
  const emitted = stringify({ [key]: probe }, EMIT_OPTIONS);
  return READER_SCHEMAS.every((schema) => {
    let back: unknown;
    try {
      back = parse(emitted, { schema, ...READER_OPTIONS });
    } catch {
      // Required: `<<: v` throws under 1.1, and returning false is what gets the key quoted.
      return false;
    }
    if (back === null || typeof back !== 'object' || Array.isArray(back)) return false;
    const record = back as Record<string, unknown>;
    const keys = Object.keys(record);
    return keys.length === 1 && keys[0] === key && record[key] === probe;
  });
});

export function toYaml(obj: unknown): string {
  const doc = new Document(obj, EMIT_OPTIONS);

  visit(doc, {
    Scalar(key, node) {
      if (key === 'key') return;
      if (typeof node.value === 'string' && !valueRoundTripsPlain(node.value)) {
        node.type = Scalar.QUOTE_DOUBLE;
      }
    },
    Pair(_, pair) {
      const { key } = pair;
      if (isScalar(key) && typeof key.value === 'string' && !keyRoundTripsPlain(key.value)) {
        key.type = Scalar.QUOTE_DOUBLE;
      }
    },
  });

  return doc.toString(EMIT_OPTIONS);
}
