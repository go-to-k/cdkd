/** On state replay or read-back revert an absent key can mean "not read back", not "removed". */
import { isDeepStrictEqual } from 'node:util';
import type { UpdateContext } from '../types/resource/contexts.js';
import type { ResourceUpdateResult } from '../types/resource/results.js';
import { safeMsg } from '../utils/display-safe.js';

export interface ImmutableProperty {
  readonly key: string;
  readonly awsDefault?: unknown;
  readonly same?: (a: unknown, b: unknown) => boolean;
}

export type ImmutableChangeKind = 'change' | 'removal' | 'addition';

type GuardContext = Pick<UpdateContext, 'replayingState' | 'desiredFromAwsReadback'> | undefined;

export function isStateBorneUpdate(context: GuardContext): boolean {
  return context?.replayingState === true || context?.desiredFromAwsReadback === true;
}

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

/** Skip rollback reverts: their diff runs backward, so a previous-only key is one AWS never took. */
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

export interface ImmutableKeepTarget {
  readonly resourceType: string;
  readonly logicalId: string;
  readonly logger: { warn: (message: string) => void };
  readonly maskSecrets?: ((text: string) => string) | undefined;
}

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
