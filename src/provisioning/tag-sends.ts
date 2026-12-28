/**
 * What an update's tag plans sent, for the read after it: a tag no call named can differ from the
 * template because somebody changed it, not because AWS applies the update late.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface TagSend {
  readonly declared: ReadonlyMap<string, string>;
  /** Read once the update is done, so what its provider added to the plan counts. */
  readonly set: ReadonlyMap<string, string>;
  readonly removed: ReadonlySet<string>;
}

const scope = new AsyncLocalStorage<TagSend[]>();

export function noteTagSend(send: TagSend): void {
  scope.getStore()?.push(send);
}

/** Runs one resource's update, every attempt of it, and adds its tag plans to `into`. */
export function collectingTagSends<T>(into: TagSend[], update: () => T): T {
  return scope.run(into, update);
}

/**
 * The tags of `declared` no plan sent, or undefined where no plan was for `declared`: a provider
 * that sends every tag makes none.
 */
export function tagsNotSentIn(
  sends: readonly TagSend[],
  declared: ReadonlyMap<string, string>
): ReadonlySet<string> | undefined {
  const isFor = ({ declared: planned }: TagSend): boolean =>
    planned.size === declared.size &&
    [...declared].every(([name, value]) => planned.get(name) === value);
  if (!sends.some(isFor)) return undefined;
  return new Set([...declared.keys()].filter((name) => !sends.some(({ set }) => set.has(name))));
}

/**
 * The tags the plans for tags of these names removed, or undefined where no plan was: the update may
 * have replaced every tag. A plan can hold the value a template only refers to, so names decide.
 */
export function tagsRemovedIn(
  sends: readonly TagSend[],
  names: ReadonlySet<string>
): ReadonlySet<string> | undefined {
  const own = sends.filter(
    ({ declared }) => declared.size === names.size && [...names].every((name) => declared.has(name))
  );
  return own.length === 0 ? undefined : new Set(own.flatMap(({ removed }) => [...removed]));
}
