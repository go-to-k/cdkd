/**
 * The siblings a kept-when-omitted row key travels with
 * (`WRITE_ONLY_KEYS_KEPT_WHEN_OMITTED` in `write-only-properties.ts`): a change
 * or re-send of one re-adds the key. Either the named keys, or every other
 * top-level key of either side but the listed (measured) ones
 * (go-to-k/cdkd#8485). A LEAF.
 */
export type TravelsWith = readonly string[] | { readonly everyKeyBut: readonly string[] };

/** Travel with every other top-level key but `keys`, the ones measured beside the omission. */
export function everyKeyBut(...keys: string[]): TravelsWith {
  return { everyKeyBut: keys };
}

/** The sibling keys of `key` under `travelsWith`, over the top-level keys of `bags`. */
export function siblingsOf(
  travelsWith: TravelsWith,
  key: string,
  bags: ReadonlyArray<Record<string, unknown>>
): readonly string[] {
  if (Array.isArray(travelsWith)) return travelsWith as readonly string[];
  const except = new Set([key, ...(travelsWith as { everyKeyBut: readonly string[] }).everyKeyBut]);
  return [...new Set(bags.flatMap((bag) => Object.keys(bag)))].filter((k) => !except.has(k));
}
