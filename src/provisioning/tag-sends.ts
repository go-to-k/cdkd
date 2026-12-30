/**
 * What an update's tag plans sent, for the read after it: a tag no call named can differ from the
 * template because somebody changed it, not because AWS applies the update late.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** The resource's own tags. */
export const OWN_TAGS = '';
/** Stands for each part of a resource whose tags the update plans one by one. */
const EVERY_PART = '*';

/** The address of a part that has tags of its own: member names, and `[list, id]` for a list entry. */
export function tagHolderAt(...steps: readonly (string | readonly [string, string])[]): string {
  return steps
    .map((step) =>
      typeof step === 'string' ? `/${step}` : `/${step[0]}/${JSON.stringify(step[1])}`
    )
    .join('');
}

export interface TagSend {
  /** `OWN_TAGS`, or a `tagHolderAt` address. */
  readonly holder: string;
  readonly declared: ReadonlyMap<string, string>;
  /** Read once the update is done, so what its provider added to the plan counts. */
  readonly set: ReadonlyMap<string, string>;
  readonly removed: ReadonlySet<string>;
  /** AWS made the part anew, without the tags the one before it had. */
  readonly isFresh?: boolean;
}

const scope = new AsyncLocalStorage<{ into: TagSend[]; holders: readonly string[] }>();

export function noteTagSend(send: Omit<TagSend, 'holder'>): void {
  const at = scope.getStore();
  at?.into.push(...at.holders.map((holder) => ({ ...send, holder })));
}

/** Runs one resource's update, every attempt of it, and adds its tag plans to `into`. */
export function collectingTagSends<T>(into: TagSend[], update: () => T): T {
  return scope.run({ into, holders: [OWN_TAGS] }, update);
}

/** The tag plans `plan` makes are for `holders`: more than one where the template repeats a part. */
export function planningTagsOf<T>(holders: readonly string[], plan: () => T): T {
  const at = scope.getStore();
  return at === undefined ? plan() : scope.run({ ...at, holders }, plan);
}

/** This update plans the tags of each part by itself, so it left a part without a plan alone. */
export function notePartsPlanned(): void {
  planningTagsOf([EVERY_PART], () =>
    noteTagSend({ declared: new Map(), set: new Map(), removed: new Set() })
  );
}

function plansOf(sends: readonly TagSend[], holder: string): readonly TagSend[] | 'left alone' {
  const own = sends.filter((send) => send.holder === holder);
  const isPlanned = holder !== OWN_TAGS && sends.some((send) => send.holder === EVERY_PART);
  return own.length === 0 && isPlanned ? 'left alone' : own;
}

/**
 * The tags of `declared` no plan for `holder` sent, or undefined where none was for `declared`: a
 * provider that sends every tag makes none.
 */
export function tagsNotSentIn(
  sends: readonly TagSend[],
  holder: string,
  declared: ReadonlyMap<string, string>
): ReadonlySet<string> | undefined {
  const plans = plansOf(sends, holder);
  if (plans === 'left alone') return new Set(declared.keys());
  const isFor = ({ declared: planned }: TagSend): boolean =>
    planned.size === declared.size &&
    [...declared].every(([name, value]) => planned.get(name) === value);
  if (!plans.some(isFor)) return undefined;
  return new Set([...declared.keys()].filter((name) => !plans.some(({ set }) => set.has(name))));
}

/**
 * The tags the plans of `holder` for tags of these names removed, or undefined where every tag may
 * have been replaced. A plan can hold the value a template only refers to, so names decide.
 */
export function tagsRemovedIn(
  sends: readonly TagSend[],
  holder: string,
  names: ReadonlySet<string>
): ReadonlySet<string> | undefined {
  const plans = plansOf(sends, holder);
  if (plans === 'left alone') return new Set();
  if (plans.some(({ isFresh }) => isFresh === true)) return undefined;
  const own = plans.filter(
    ({ declared }) => declared.size === names.size && [...names].every((name) => declared.has(name))
  );
  return own.length === 0 ? undefined : new Set(own.flatMap(({ removed }) => [...removed]));
}
