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
 * values counts there, as before. A key the stored record OMITS while the
 * previous side holds it is not sent, but it is not silent either
 * (go-to-k/cdkd#8115): {@link keepImmutablesOnStateReplay} warns and records
 * the value AWS keeps.
 */
import { isDeepStrictEqual } from 'node:util';
import type { UpdateContext } from '../types/resource/contexts.js';
import type { ResourceUpdateResult } from '../types/resource/results.js';
import { safeMsg } from '../utils/display-safe.js';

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

/**
 * On a state-borne bag, the guarded keys the desired side OMITS while the
 * previous side holds them (at a value apart from `awsDefault`), with the
 * previous value: what AWS keeps, since the update sends nothing for them.
 * `undefined` on the template path (the guard refuses there) or when none.
 *
 * Only this one-sided arm: a key the desired side declares and the previous
 * side lacks is the value the record already claims, and two declared values
 * that differ are refused on every path.
 */
export function immutablesKeptOnStateReplay(
  specs: readonly ImmutableProperty[],
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  context?: GuardContext
): Record<string, unknown> | undefined {
  if (!isStateBorneUpdate(context)) return undefined;
  let kept: Record<string, unknown> | undefined;
  for (const spec of specs) {
    const prev = previous[spec.key];
    if (desired[spec.key] !== undefined || prev === undefined) continue;
    const same = spec.same ?? isDeepStrictEqual;
    if (spec.awsDefault !== undefined && same(spec.awsDefault, prev)) continue;
    (kept ??= {})[spec.key] = prev;
  }
  return kept;
}

/** Where {@link keepImmutablesOnStateReplay} names the resource and warns. */
export interface ImmutableKeepTarget {
  readonly resourceType: string;
  readonly logicalId: string;
  /** The provider's logger, or an already-masked sink. */
  readonly logger: { warn: (message: string) => void };
  /** `UpdateContext.maskSecrets`, applied to the line when given. */
  readonly maskSecrets?: ((text: string) => string) | undefined;
}

/**
 * Run a guarded provider's `update()` and, on a state-borne bag whose stored
 * record omits a key AWS fixed at creation (go-to-k/cdkd#8115), warn once per
 * key and record the value AWS keeps through `effectiveProperties`, so the
 * record does not drift from AWS. Nothing is sent for the key either way, and
 * the update's own outcome is unchanged: a failure is rethrown, and a
 * replacement (`wasReplaced`) created the resource from the desired bag.
 *
 * CloudFormation never reaches this: its forward update of such a key fails
 * (AppSync `Visibility`: `UPDATE_FAILED`, go-to-k/cdkd#8092), so its rollback
 * has nothing to restore. cdkd reaches it only through a record that already
 * disagrees with AWS (written before #8112, or a baseline lacking the key).
 */
export async function keepImmutablesOnStateReplay<R extends ResourceUpdateResult>(
  specs: readonly ImmutableProperty[],
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  context: GuardContext,
  target: ImmutableKeepTarget,
  run: () => Promise<R>
): Promise<R> {
  const kept = immutablesKeptOnStateReplay(specs, desired, previous, context);
  const result = await run();
  if (kept === undefined || result.wasReplaced) return result;
  for (const key of Object.keys(kept)) {
    const line = safeMsg`${target.resourceType} ${target.logicalId}: the stored record omits ${key}, which AWS fixes at creation, so nothing was sent for it; AWS keeps the value the resource was created with, and the record keeps that value too.`;
    target.logger.warn(target.maskSecrets ? target.maskSecrets(line) : line);
  }
  return {
    ...result,
    effectiveProperties: { ...(result.effectiveProperties ?? desired), ...kept },
  };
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
