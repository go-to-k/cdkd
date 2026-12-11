/**
 * go-to-k/cdkd#8038: one representation for comparing a bag with ANOTHER
 * record of the stack.
 *
 * Since #8036 / #8038 the bag a provider receives (create, update, delete) is
 * converted to its schema's scalar types, while the sibling records a holder
 * check reads (`getStackRecords()`) are as an older cdkd wrote them: a string
 * member recorded as the number `123456789012`, a boolean as `'False'`. A
 * holder check comparing the two raw misses the holder, and a delete removes
 * what another record still holds. Every such comparison reads both sides
 * through one of these, never the record the provider WRITES (a restore
 * sends the holder's recorded bag as it is).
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

/**
 * Every number or boolean leaf as its text (`123456789012` ->
 * `'123456789012'`), so a STRING member compares equal whether a record holds
 * it as written or converted. Safe on one side only for a predicate that
 * compares STRING members or physical ids: the conversion of a string member
 * yields exactly that text, and string leaves are untouched. A predicate
 * comparing a NUMBER or BOOLEAN member (a port, a flag) must apply it, or
 * {@link comparableBag}, to both sides: the converted side holds `8080`, which
 * one-sided text (`'8080'`) never equals.
 */
export function scalarText(value: unknown): unknown {
  return mapLeaves(value, (v) => (typeof v === 'number' || typeof v === 'boolean' ? String(v) : v));
}

/**
 * {@link scalarText}, plus a boolean spelled in any case read as its lowercase
 * text (`'False'` and `false` -> `'false'`), for comparing WHOLE bags, whose
 * boolean members the conversion retypes. Apply it to BOTH sides: it also
 * folds a string member that happens to spell a boolean.
 */
export function comparableBag(value: unknown): unknown {
  return mapLeaves(value, (v) => {
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    if (typeof v === 'string' && /^(true|false)$/i.test(v)) return v.toLowerCase();
    return v;
  });
}
