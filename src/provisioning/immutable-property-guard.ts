/**
 * The update-path guard for a property AWS fixes at creation (go-to-k/cdkd#8092).
 *
 * A provider's `update()` refuses a change of such a property before any AWS
 * call: the update API has no member for it, so sending the rest would exit 0
 * while AWS keeps the old value and the state records the new one. The guards
 * used to compare only when BOTH sides carried the key, so a REMOVAL (declared
 * before, absent now) and an ADDITION slipped through as that silent no-op.
 *
 * On a template-path update both sides are templates: an absent key means
 * "AWS's default" (or, for a name, "a generated one"), so absence is compared
 * like any value — through `awsDefault` when AWS documents one, else as a
 * value no declared one equals.
 *
 * On a state replay (`replayingState`, a rollback revert) or a read-back revert
 * (`desiredFromAwsReadback`, `cdkd drift --revert`) an absent key can mean
 * "not read back" rather than "removed", so only a change between two DEFINED
 * values counts there, as before.
 */
import { isDeepStrictEqual } from 'node:util';
import type { UpdateContext } from '../types/resource/contexts.js';

export interface ImmutableProperty {
  /** Top-level template key. */
  readonly key: string;
  /**
   * The value AWS holds when the key is never sent. With it, removing a key
   * declared AT the default (or adding one declared at it) is no change.
   */
  readonly awsDefault?: unknown;
  /** Same-value test for two present values; deep equality when absent. */
  readonly same?: (a: unknown, b: unknown) => boolean;
}

export type ImmutableChangeKind = 'change' | 'removal' | 'addition';

type GuardContext = Pick<UpdateContext, 'replayingState' | 'desiredFromAwsReadback'> | undefined;

/** True when the bag came from a state record or an AWS read-back. */
export function isStateBorneUpdate(context: GuardContext): boolean {
  return context?.replayingState === true || context?.desiredFromAwsReadback === true;
}

/**
 * How `spec.key` moved between `previous` and `desired`, or `undefined` when it
 * did not move (or cannot be judged on this path).
 */
export function immutablePropertyChange(
  spec: ImmutableProperty,
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  context?: GuardContext
): ImmutableChangeKind | undefined {
  const next = desired[spec.key];
  const prev = previous[spec.key];
  const same = spec.same ?? isDeepStrictEqual;
  if (next !== undefined && prev !== undefined) {
    return same(next, prev) ? undefined : 'change';
  }
  if (next === undefined && prev === undefined) return undefined;
  if (isStateBorneUpdate(context)) return undefined;
  if (spec.awsDefault !== undefined) {
    const a = next ?? spec.awsDefault;
    const b = prev ?? spec.awsDefault;
    if (same(a, b)) return undefined;
  }
  return next === undefined ? 'removal' : 'addition';
}

/** How a refusal names the move: "changed", "removed from the template", ... */
export function immutableChangeWord(kind: ImmutableChangeKind): string {
  switch (kind) {
    case 'change':
      return 'changed';
    case 'removal':
      return 'removed from the template; AWS keeps the value it was created with';
    case 'addition':
      return 'newly declared; AWS keeps the value it was created with';
  }
}

/** The first spec of `specs` that moved, with how. */
export function firstImmutablePropertyChange(
  specs: readonly ImmutableProperty[],
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  context?: GuardContext
): { key: string; kind: ImmutableChangeKind } | undefined {
  for (const spec of specs) {
    const kind = immutablePropertyChange(spec, desired, previous, context);
    if (kind !== undefined) return { key: spec.key, kind };
  }
  return undefined;
}
