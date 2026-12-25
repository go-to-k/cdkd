import { keyOrderFreeJson } from '../../deployment/deploy-value-equality.js';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../../deployment/secret-redaction/recorded-secrecy.js';
import { isIntrinsicShaped } from '../../provisioning/create-only-properties.js';
import type { ReplacementRulesRegistry, ReplacementSiblings } from '../replacement-rules.js';
import { namesSameCreateTimeValue } from '../replacement-rules/declared-defaults.js';
import { switchedOffReplacingMember } from '../replacement-rules/removal-arm.js';
import { onlineReshardingKeepsInPlace } from './elasticache-online-resharding.js';
import { versionUpgradeKeepsInPlace } from './version-upgrade-policy.js';

/**
 * A new diff pass that keeps a create-only change in place must be mirrored here, or the deploy
 * replaces what the diff kept.
 */
export type ResolvedCreateOnlyMove =
  | { readonly verdict: 'keep' }
  | { readonly verdict: 'replace' | 'uncomparable'; readonly paths: readonly string[] };

export function resolvedCreateOnlyMove(input: {
  readonly rules: Pick<
    ReplacementRulesRegistry,
    'requiresReplacement' | 'isClassified' | 'canReplace'
  >;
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
    namesSameCreateTimeValue(resourceType, key, current, desired, input.siblings) ||
    onlineReshardingKeepsInPlace(resourceType, key, input.updatePolicy) ||
    versionUpgradeKeepsInPlace(resourceType, key, input.updatePolicy)
  ) {
    return { verdict: 'keep' };
  }
  if (rules.isClassified(resourceType, key)) {
    if (!rules.canReplace(resourceType, key)) return { verdict: 'keep' };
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
  const switchedOff = switchedOffReplacingMember(resourceType, key, current, desired);
  if (switchedOff !== undefined) moved.push(switchedOff);
  if (moved.length > 0) return { verdict: 'replace', paths: moved };
  if (uncomparable.length > 0) return { verdict: 'uncomparable', paths: uncomparable };
  return { verdict: 'keep' };
}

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
  if (before.length !== after.length) return 'moved';
  let result: 'moved' | 'unmoved' | 'uncomparable' = 'unmoved';
  for (let i = 0; i < before.length; i++) {
    if (before[i] === undefined || after[i] === undefined) continue;
    const move = leafMove(before[i], after[i]);
    if (move === 'moved') return 'moved';
    if (move === 'uncomparable') result = 'uncomparable';
  }
  return result;
}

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

/** A value the deploy's comparison cannot judge: masked, or still a dynamic reference. */
export function hidesValue(value: unknown): boolean {
  return mentionsMask(value) || valueMentionsDynamicReference(value);
}
