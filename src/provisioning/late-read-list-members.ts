import { coerceCfnBoolean } from './config-shape.js';

type Bag = Record<string, unknown>;

const isRecord = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

interface LateReadListMember {
  readonly list: string;
  /** The member that tells the items of the list apart. */
  readonly id: string;
  readonly member: string;
  /** What AWS sets where a write leaves the member out. */
  readonly unset: unknown;
  /** False for text such as a dynamic reference: it is never compared or sent. */
  readonly isKnown: (value: unknown) => boolean;
}

const TAG_FLAG = {
  list: 'Tags',
  id: 'Key',
  member: 'PropagateAtLaunch',
  unset: false,
  isKnown: (value) => typeof value === 'boolean',
} as const satisfies LateReadListMember;

export const INSIGHT_CATEGORIES = {
  list: 'InsightSelectors',
  id: 'InsightType',
  member: 'EventCategories',
  unset: ['Management'],
  isKnown: (value) =>
    Array.isArray(value) && value.every((one) => typeof one === 'string' && /^\w+$/.test(one)),
} as const satisfies LateReadListMember;

/** An update leaves an empty list out, so AWS sets the default for it too. */
const isUnset = (value: unknown): boolean =>
  value === undefined || (Array.isArray(value) && value.length === 0);

const LATE_READ: ReadonlyMap<string, LateReadListMember> = new Map<string, LateReadListMember>([
  ['AWS::AutoScaling::AutoScalingGroup', TAG_FLAG],
  ['AWS::CloudTrail::Trail', INSIGHT_CATEGORIES],
]);

/** Whether each true/false member that both spellings of a tag have is the same. */
export function tagFlagsHeld(desired: unknown, live: unknown): boolean {
  if (!Array.isArray(desired) || !Array.isArray(live)) return true;
  const held = new Map((live as unknown[]).filter(isRecord).map((tag) => [tag['Key'], tag]));
  return (desired as unknown[]).filter(isRecord).every((tag) =>
    Object.entries(held.get(tag['Key']) ?? {}).every(([member, value]) => {
      const wanted = coerceCfnBoolean(tag[member]);
      return typeof value !== 'boolean' || wanted === undefined || wanted === value;
    })
  );
}

/**
 * `sent` with what AWS sets for the member where an item leaves it out, unless `read` answers the
 * item without it: a read that never shows the member would never show the default.
 */
export function withUnsetListMember<T extends Readonly<Bag>>(
  resourceType: string,
  sent: T,
  read: Readonly<Bag> | undefined
): T {
  const row = LATE_READ.get(resourceType);
  const items = row && sent[row.list];
  if (row === undefined || !Array.isArray(items)) return sent;
  const lacks = (item: unknown): item is Bag => isRecord(item) && isUnset(item[row.member]);
  if (!items.some(lacks)) return sent;
  const held = read?.[row.list];
  const live = Array.isArray(held) ? (held as unknown[]).filter(isRecord) : [];
  const isShown = (item: Bag): boolean => {
    const own = live.find((one) => one[row.id] === item[row.id]);
    return own === undefined ? !live.some(lacks) : !lacks(own);
  };
  return {
    ...sent,
    [row.list]: items.map((item: unknown) =>
      lacks(item) && isShown(item) ? { ...item, [row.member]: structuredClone(row.unset) } : item
    ),
  };
}

/**
 * `baseline` with the member at each item that lacks it, as one an older cdkd read does: as the
 * template has the item, else as AWS holds it. Without it a write is refused, or resets the member.
 * An item AWS answers without the member stays: there is nothing to compare.
 */
export function withLateReadListMember(
  resourceType: string,
  baseline: Bag,
  aws: Readonly<Bag>,
  template: Readonly<Bag>
): Bag {
  const row = LATE_READ.get(resourceType);
  if (row === undefined) return baseline;
  const { list, id, member, unset, isKnown } = row;
  const items = baseline[list];
  const lacks = (item: unknown): item is Bag =>
    isRecord(item) && typeof item[id] === 'string' && isUnset(item[member]);
  if (!Array.isArray(items) || !items.some(lacks)) return baseline;
  const live = Array.isArray(aws[list]) ? (aws[list] as unknown[]) : [];
  const unread = new Set(live.filter(lacks).map((item) => item[id]));
  const held = new Map<unknown, unknown>();
  for (const bag of [aws, template]) {
    for (const item of Array.isArray(bag[list]) ? (bag[list] as unknown[]) : []) {
      if (!isRecord(item)) continue;
      const value = isUnset(item[member]) ? unset : (item[member] ?? unset);
      if (isKnown(value)) held.set(item[id], value);
    }
  }
  return {
    ...baseline,
    [list]: items.map((item: unknown) =>
      lacks(item) && !unread.has(item[id])
        ? { ...item, [member]: structuredClone(held.has(item[id]) ? held.get(item[id]) : unset) }
        : item
    ),
  };
}
