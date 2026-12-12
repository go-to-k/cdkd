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
 * values counts there, as before. A `drift --revert` baseline OMITTING a key
 * AWS holds is not sent, but not silent either (go-to-k/cdkd#8115):
 * {@link warnImmutablesKeptOnRevert} warns.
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
 * On a `cdkd drift --revert` bag, the guarded keys the desired side OMITS while
 * the previous side (AWS's read-back) holds them at a value apart from
 * `awsDefault`: the revert would reset them, but AWS fixed them at creation,
 * so the update sends nothing for them. Empty on every other path.
 *
 * Not on a rollback revert (`replayingState`): its diff runs BACKWARD. The
 * desired side is the record being restored and the previous side the forward
 * one, so a key only the previous side holds is one the forward deploy newly
 * DECLARED, which AWS never took (the template-path guard refuses it; a cdkd
 * older than #8112 recorded it unsent). The restored record already matches
 * AWS there, as a CloudFormation rollback re-applying the old template does.
 */
export function immutablesKeptOnReadbackRevert(
  specs: readonly ImmutableProperty[],
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  context?: GuardContext
): string[] {
  if (context?.desiredFromAwsReadback !== true) return [];
  return specs
    .filter((spec) => {
      const prev = previous[spec.key];
      if (desired[spec.key] !== undefined || prev === undefined) return false;
      const same = spec.same ?? isDeepStrictEqual;
      return spec.awsDefault === undefined || !same(spec.awsDefault, prev);
    })
    .map((spec) => spec.key);
}

/** Where {@link warnImmutablesKeptOnRevert} names the resource and warns. */
export interface ImmutableKeepTarget {
  readonly resourceType: string;
  readonly logicalId: string;
  /** The provider's logger, or an already-masked sink. */
  readonly logger: { warn: (message: string) => void };
  /** `UpdateContext.maskSecrets`, applied to the line when given. */
  readonly maskSecrets?: ((text: string) => string) | undefined;
}

/**
 * Run a guarded provider's `update()` and, on a `cdkd drift --revert` whose
 * baseline omits a key AWS fixed at creation (go-to-k/cdkd#8115), warn once
 * per key that the revert could not reset it, instead of reporting a clean
 * revert in silence. Nothing else changes: nothing is sent for the key, the
 * result (and so the record) is the update's own, a failure is rethrown, and a
 * replacement (`wasReplaced`) is not warned about. The drift stays reported,
 * which is what AWS holds; only a replacement changes the key.
 *
 * CloudFormation never reaches this: its forward update of such a key fails
 * (AppSync `Visibility`: `UPDATE_FAILED`, go-to-k/cdkd#8092). cdkd reaches it
 * only through a baseline that already disagrees with AWS (written before
 * #8112).
 */
export async function warnImmutablesKeptOnRevert<R extends ResourceUpdateResult>(
  specs: readonly ImmutableProperty[],
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  context: GuardContext,
  target: ImmutableKeepTarget,
  run: () => Promise<R>
): Promise<R> {
  const kept = immutablesKeptOnReadbackRevert(specs, desired, previous, context);
  const result = await run();
  if (result.wasReplaced) return result;
  const mask = target.maskSecrets ?? ((text: string) => text);
  for (const key of kept) {
    target.logger.warn(
      mask(
        safeMsg`${target.resourceType} ${target.logicalId}: drift --revert cannot reset ${key}: AWS fixes it at creation, so nothing was sent for it and AWS keeps its value; replace the resource to change it.`
      )
    );
  }
  return result;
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
