type Bag = Record<string, unknown>;

const isRecord = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export interface LateReadListMember {
  readonly list: string;
  /** The member that tells the items of the list apart. */
  readonly id: string;
  readonly member: string;
  /** What AWS sets where a write leaves the member out. */
  readonly unset: unknown;
}

/**
 * `baseline` with the member at each item that lacks it, as one an older cdkd read does: as the
 * template has the item, else as AWS holds it. Without it a write is refused, or resets the member.
 */
export function withLateReadListMember(
  baseline: Bag,
  aws: Readonly<Bag>,
  template: Readonly<Bag>,
  { list, id, member, unset }: LateReadListMember
): Bag {
  const items = baseline[list];
  const lacks = (item: unknown): item is Bag =>
    isRecord(item) && typeof item[id] === 'string' && item[member] === undefined;
  if (!Array.isArray(items) || !items.some(lacks)) return baseline;
  const held = new Map<unknown, unknown>();
  for (const bag of [aws, template]) {
    for (const item of Array.isArray(bag[list]) ? (bag[list] as unknown[]) : []) {
      if (isRecord(item)) held.set(item[id], item[member] ?? unset);
    }
  }
  return {
    ...baseline,
    [list]: items.map((item: unknown) =>
      lacks(item)
        ? { ...item, [member]: structuredClone(held.has(item[id]) ? held.get(item[id]) : unset) }
        : item
    ),
  };
}
