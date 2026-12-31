import { type Bag, isBag, isLoopKey, subNames } from './template-reads.js';

/**
 * What the value of a parked entry depends on beyond its own text: the conditions and mappings it
 * names, and the known values these and the entry read. A name counts wherever it stands, so the
 * result can hold too much, never too little.
 */
export function parkedReads(
  entry: string,
  { Conditions, Mappings }: Bag,
  known: ReadonlyMap<string, string>
): string {
  const quoted = (name: string): string => JSON.stringify(name);
  const found = new Map<string, string>();
  let text = entry;
  for (let grew = true; grew;) {
    grew = false;
    const mappings = Object.entries(isBag(Mappings) ? Mappings : {});
    const computed =
      text.includes('Fn::FindInMap') && !mappings.some(([name]) => text.includes(quoted(name)));
    const parts = [
      ...Object.entries(isBag(Conditions) ? Conditions : {}).filter(
        ([name]) => isLoopKey(name) || text.includes(quoted(name))
      ),
      ...mappings.filter(([name]) => computed || text.includes(quoted(name))),
    ];
    for (const [name, value] of parts) {
      const part = JSON.stringify([name, value]);
      if (found.has(part)) continue;
      found.set(part, part);
      text += part;
      grew = true;
    }
  }
  const named = new Set(subNames(text));
  const computed = /"Ref":(?:\{|"[^"]*[$&]\{)/.test(text);
  const values = [...known].filter(
    ([name]) => computed || named.has(name) || text.includes(quoted(name))
  );
  return JSON.stringify([[...found.keys()], values]);
}
