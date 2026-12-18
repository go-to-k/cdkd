import { keyOrderFreeJson } from '../../deployment/deploy-value-equality.js';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../../deployment/secret-redaction/recorded-secrecy.js';
import { isIntrinsicShaped } from '../../provisioning/create-only-properties.js';
import type { ReplacementRulesRegistry, ReplacementSiblings } from '../replacement-rules.js';
import { onlineReshardingKeepsInPlace } from './elasticache-online-resharding.js';
import { versionUpgradeKeepsInPlace } from './version-upgrade-policy.js';

/**
 * go-to-k/cdkd#8609: the replace-or-update verdict for a top-level property
 * whose RESOLVED value moved against its record, which the deploy engine asks
 * after resolution. The diff decides on values resolved against the state
 * BEFORE the deploy, so a create-only value that moves only because a
 * resource it reads was replaced (or moved an attribute) in this deploy is
 * judged here, as CloudFormation judges the resolved template it updates.
 *
 * It answers the ordinary diff's question (`compareProperties`) over the two
 * resolved bags: the registry first (a hand or conditional rule, with the
 * values and siblings), then for a property the registry does not classify
 * every schema create-only path under it, whole or nested, compared AT that
 * path. The two `UpdatePolicy` keeps (#7100, #7130) hold as in the diff: a
 * new diff pass that keeps a create-only change in place must be mirrored
 * here, or the deploy replaces what the diff kept.
 *
 * Only VALUES are judged here: a property, or a value at a path, present on
 * one side only is a template change, which the diff decided already. The
 * exception is an item added or removed under a `*` path
 * (`createOnlyPathMove`), a move, as the diff reads any change there. A
 * difference only a `***` mask or a `{{resolve:` dynamic reference could
 * explain cannot be compared, and answers `uncomparable` (never a
 * replacement); a moved leaf beside such a value is still a move. The
 * equality is `keyOrderFreeJson`, the one the engine's no-change skip and
 * ceiling lowering compare the same bags with.
 */
export type ResolvedCreateOnlyMove =
  | { readonly verdict: 'keep' }
  | { readonly verdict: 'replace' | 'uncomparable'; readonly paths: readonly string[] };

export function resolvedCreateOnlyMove(input: {
  readonly rules: Pick<ReplacementRulesRegistry, 'requiresReplacement' | 'isClassified'>;
  readonly resourceType: string;
  readonly key: string;
  readonly current: unknown;
  readonly desired: unknown;
  readonly siblings: ReplacementSiblings;
  readonly createOnlyPaths: ReadonlyArray<readonly string[]>;
  readonly updatePolicy: unknown;
}): ResolvedCreateOnlyMove {
  const { rules, resourceType, key, current, desired } = input;
  if (current === undefined || desired === undefined) return { verdict: 'keep' };
  if (keyOrderFreeJson(current) === keyOrderFreeJson(desired)) return { verdict: 'keep' };
  if (
    onlineReshardingKeepsInPlace(resourceType, key, input.updatePolicy) ||
    versionUpgradeKeepsInPlace(resourceType, key, input.updatePolicy)
  ) {
    return { verdict: 'keep' };
  }
  if (rules.isClassified(resourceType, key)) {
    // A rule judges the whole property's values, which a mask hides.
    if (leafMove(current, desired) === 'uncomparable') {
      return { verdict: 'uncomparable', paths: [key] };
    }
    return rules.requiresReplacement(resourceType, key, current, desired, input.siblings)
      ? { verdict: 'replace', paths: [key] }
      : { verdict: 'keep' };
  }
  const moved: string[] = [];
  const uncomparable: string[] = [];
  for (const path of input.createOnlyPaths) {
    if (path[0] !== key) continue;
    const move = createOnlyPathMove(path, current, desired);
    if (move === 'moved') moved.push(path.join('.'));
    else if (move === 'uncomparable') uncomparable.push(path.join('.'));
  }
  if (moved.length > 0) return { verdict: 'replace', paths: moved };
  if (uncomparable.length > 0) return { verdict: 'uncomparable', paths: uncomparable };
  return { verdict: 'keep' };
}

/**
 * Did the value AT the create-only `path` (its first segment the top-level
 * key) move between the key's `current` and `desired` values? A `*` segment
 * reads every item of a list. An unresolved intrinsic on the way on either
 * side is `uncomparable` when the values differ, never a move.
 */
export function createOnlyPathMove(
  path: readonly string[],
  current: unknown,
  desired: unknown
): 'moved' | 'unmoved' | 'uncomparable' {
  const before = valuesAt(current, path.slice(1));
  const after = valuesAt(desired, path.slice(1));
  if (before === undefined || after === undefined) {
    return keyOrderFreeJson(current) === keyOrderFreeJson(desired) ? 'unmoved' : 'uncomparable';
  }
  // An item added or removed under a `*` changes the create-only members the
  // list holds: a move, as the diff reads any change under a `*` path.
  if (before.length !== after.length) return 'moved';
  let result: 'moved' | 'unmoved' | 'uncomparable' = 'unmoved';
  for (let i = 0; i < before.length; i++) {
    // Present on one side only: a template change, the diff's.
    if (before[i] === undefined || after[i] === undefined) continue;
    const move = leafMove(before[i], after[i]);
    if (move === 'moved') return 'moved';
    if (move === 'uncomparable') result = 'uncomparable';
  }
  return result;
}

/**
 * The values at `segments` under `value`, or `undefined` when an unresolved
 * intrinsic sits on the way. A node of another shape than the path expects
 * (a scalar or list where an object is, an object where a `*` list is) holds
 * nothing at the path, as an absent container does: a presence the diff
 * judges, never a move.
 */
function valuesAt(value: unknown, segments: readonly string[]): unknown[] | undefined {
  let level: unknown[] = [value];
  for (const segment of segments) {
    const next: unknown[] = [];
    for (const node of level) {
      if (node === null || typeof node !== 'object') {
        next.push(undefined);
        continue;
      }
      if (!Array.isArray(node) && isIntrinsicShaped(node)) return undefined;
      if (segment === '*') {
        if (Array.isArray(node)) next.push(...(node as unknown[]));
        else next.push(undefined);
        continue;
      }
      next.push(Array.isArray(node) ? undefined : (node as Record<string, unknown>)[segment]);
    }
    level = next;
  }
  return level;
}

/**
 * Two values compared leaf by leaf: equal, a move, or a difference only a
 * mask or a dynamic reference could hide. Containers of the same shape are
 * walked, so a moved plain leaf beside a masked one is still a move.
 */
function leafMove(a: unknown, b: unknown): 'moved' | 'unmoved' | 'uncomparable' {
  if (keyOrderFreeJson(a) === keyOrderFreeJson(b)) return 'unmoved';
  const container = (v: unknown): v is object => v !== null && typeof v === 'object';
  if (container(a) && container(b) && Array.isArray(a) === Array.isArray(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k))) {
      let result: 'moved' | 'unmoved' | 'uncomparable' = 'unmoved';
      for (const k of ka) {
        const move = leafMove((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]);
        if (move === 'moved') return 'moved';
        if (move === 'uncomparable') result = 'uncomparable';
      }
      return result;
    }
  }
  return hidesValue(a) || hidesValue(b) ? 'uncomparable' : 'moved';
}

function hidesValue(value: unknown): boolean {
  return mentionsMask(value) || valueMentionsDynamicReference(value);
}
