import {
  holdsMaskLeaf,
  isMaskLeaf,
  mentionsDynamicReference,
} from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { equalModuloMask } from '../../../analyzer/drift-calculator.js';
import { hasPlainPrototype, hasOwnKey, ownValue, defineOwnKey } from '../../../utils/own-keys.js';
import {
  readbackIdentityKeyFor,
  statusCodeKeyedListAt,
  SECRET_MASK,
  isSingleDynamicReferenceToken as isWholeDynamicReference,
  type RecordedSecretValues,
  recordMaskOnlyValue,
  recordMaskOnlyValuesIn,
} from '../../../deployment/secret-redaction.js';
import { getAtPath } from './accept.js';
import { isPlainRecord } from './revert-merge.js';
import { deepEqualUnordered } from './revert-payload.js';

/**
 * At 1-vs-1, `acceptForcedSingleton` is for the token walk only: its refusal writes the token; the
 * mask walk's drops the resource, so it refuses.
 */
export function pairedLiveItems(
  send: readonly unknown[],
  live: unknown,
  wildcardLeaf: (leaf: unknown) => boolean = isMaskLeaf,
  carriesWildcard: (value: unknown) => boolean = holdsMaskLeaf,
  acceptForcedSingleton = false,
  scopedIdentityKeys: readonly string[] = []
): readonly unknown[] | undefined {
  if (!Array.isArray(live)) return undefined;
  if (acceptForcedSingleton && send.length === 1 && live.length === 1) return live;
  const key = readbackIdentityKeyFor(send, live, scopedIdentityKeys);
  // A Region tells which value to hide, never which one to send.
  if (key !== undefined && key !== 'Region') {
    const byIdentity = new Map<unknown, unknown>();
    for (const item of live) byIdentity.set((item as Record<string, unknown>)[key], item);
    // An identity that is itself a token or mask is never paired on: a live element can literally
    // hold `***` or the token text.
    return send.map((item) => {
      const identity = (item as Record<string, unknown>)[key];
      return isTokenOrMaskLeaf(identity) ? undefined : byIdentity.get(identity);
    });
  }
  if (live.length !== send.length) return undefined;
  let wildcardSlots = 0;
  let compared = 0;
  for (let i = 0; i < send.length; i++) {
    if (carriesWildcard(send[i])) wildcardSlots++;
    const corroborated = corroboratedLeafCount(send[i], live[i], wildcardLeaf);
    if (corroborated === undefined) return undefined;
    compared += corroborated;
  }
  if (wildcardSlots > 1 || compared === 0) return undefined;
  return live;
}

export function isTokenOrMaskLeaf(leaf: unknown): boolean {
  if (isMaskLeaf(leaf)) return true;
  return (
    typeof leaf === 'string' && mentionsDynamicReference(leaf) && isWholeDynamicReference(leaf)
  );
}

/** Cycle-guarded: raw `readCurrentState` values can be self-referential. */
export function carriesTokenOrMask(value: unknown): boolean {
  const seen = new Set<object>();
  const walkNode = (node: unknown): boolean => {
    if (isTokenOrMaskLeaf(node)) return true;
    if (node === null || typeof node !== 'object') return false;
    if (seen.has(node)) return false;
    seen.add(node);
    if (Array.isArray(node)) return node.some(walkNode);
    return Object.values(node).some(walkNode);
  };
  return walkNode(value);
}

function corroboratedLeafCount(
  send: unknown,
  live: unknown,
  wildcardLeaf: (leaf: unknown) => boolean = isMaskLeaf
): number | undefined {
  if (wildcardLeaf(send)) return 0;
  if (Array.isArray(send)) {
    if (!Array.isArray(live) || live.length !== send.length) return undefined;
    let total = 0;
    for (let i = 0; i < send.length; i++) {
      const corroborated = corroboratedLeafCount(send[i], live[i], wildcardLeaf);
      if (corroborated === undefined) return undefined;
      total += corroborated;
    }
    return total;
  }
  if (isPlainRecord(send)) {
    // Non-plain objects have no own keys, so two differing `Date`s would compare equal: treat as a
    // contradiction.
    if (!hasPlainPrototype(send)) return undefined;
    if (!isPlainRecord(live) || !hasPlainPrototype(live)) return undefined;
    const keys = Object.keys(send);
    if (keys.length !== Object.keys(live).length) return undefined;
    let total = 0;
    for (const k of keys) {
      if (!Object.prototype.hasOwnProperty.call(live, k)) return undefined;
      const corroborated = corroboratedLeafCount(send[k], live[k], wildcardLeaf);
      if (corroborated === undefined) return undefined;
      total += corroborated;
    }
    return total;
  }
  return deepEqualUnordered(send, live) ? 1 : undefined;
}

export function overlayLiveAtUncertifiedPaths(
  send: Record<string, unknown>,
  uncertifiedPaths: readonly string[],
  awsProperties: Record<string, unknown>,
  baseline: Record<string, unknown>,
  secrets: RecordedSecretValues,
  overlaidTopLevelKeys: ReadonlySet<string>,
  spelledKeys?: ReadonlySet<string>
): Record<string, unknown> {
  if (uncertifiedPaths.length === 0) return send;
  let out = send;
  for (const path of uncertifiedPaths) {
    const live = getAtPath(awsProperties, path);
    const masked = getAtPath(baseline, path);
    const aligned = live !== undefined && equalModuloMask(masked, live, SECRET_MASK);
    // Register needles for every uncertified path, overlaid or not: the provider's echo of live
    // values can be persisted to state.
    if (!aligned) {
      if (live !== undefined) recordMaskOnlyLiveSubtree(live, secrets, spelledKeys);
      continue;
    }
    const needles: string[] = [];
    const collect = (b: unknown, l: unknown): void => {
      if (isMaskLeaf(b)) {
        if (typeof l === 'string') needles.push(l);
        else recordMaskOnlyLiveSubtree(l, secrets, spelledKeys);
        return;
      }
      if (Array.isArray(b) && Array.isArray(l)) {
        b.forEach((item, i) => collect(item, l[i]));
        return;
      }
      if (b !== null && typeof b === 'object' && l !== null && typeof l === 'object') {
        for (const key of Object.keys(b)) {
          if (hasOwnKey(l, key)) {
            collect(
              (b as Record<string, unknown>)[key],
              ownValue(l as Record<string, unknown>, key)
            );
          }
        }
      }
    };
    collect(masked, live);
    for (const needle of needles) recordMaskOnlyValue(secrets, needle);
    const topLevelKey = path.split('.', 1)[0] ?? '';
    if (overlaidTopLevelKeys.has(topLevelKey)) out = withValueAtPath(out, path, live);
  }
  return out;
}

function recordMaskOnlyLiveSubtree(
  live: unknown,
  secrets: RecordedSecretValues,
  spelledKeys?: ReadonlySet<string>
): void {
  if (typeof live === 'number' || typeof live === 'boolean') {
    recordMaskOnlyValue(secrets, String(live));
    return;
  }
  recordMaskOnlyValuesIn(live, secrets);
  const seen = new Set<object>();
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (spelledKeys?.has(key) !== true) recordMaskOnlyValue(secrets, key);
      walk(value);
    }
  };
  walk(live);
}

export function keepBaselineAtUncertifiedPaths(
  delta: Record<string, unknown>,
  uncertifiedPaths: readonly string[],
  baseline: Record<string, unknown>
): Record<string, unknown> {
  let out = delta;
  for (const path of uncertifiedPaths) {
    // A dropped key is an own `undefined` (becomes a delete); restoring over it would resurrect
    // it.
    if (getAtPath(out, path) === undefined) continue;
    const kept = getAtPath(baseline, path);
    if (kept === undefined) continue;
    out = withValueAtPath(out, path, kept);
  }
  return out;
}

function withValueAtPath(
  bag: Record<string, unknown>,
  path: string,
  value: unknown
): Record<string, unknown> {
  const [head, ...rest] = path.split('.');
  if (head === undefined) return bag;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(bag)) defineOwnKey(out, k, v);
  if (rest.length === 0) {
    defineOwnKey(out, head, value);
    return out;
  }
  const child = hasOwnKey(bag, head) ? ownValue(bag, head) : undefined;
  if (child === null || typeof child !== 'object' || Array.isArray(child)) return bag;
  if (!hasPlainPrototype(child)) return bag;
  defineOwnKey(out, head, withValueAtPath(child as Record<string, unknown>, rest.join('.'), value));
  return out;
}

function renderRevertPath(path: readonly (string | number)[]): string {
  return path
    .map((key, i) => (typeof key === 'number' ? `[${key}]` : i === 0 ? key : `.${key}`))
    .join('');
}

/**
 * `corroborationSource` must be the pre-token-pass bag (live values copied into `send` would
 * corroborate themselves). MUTATES `secrets`.
 */
export function preserveLiveValuesAtMaskedLeaves(
  send: Record<string, unknown>,
  awsProperties: Record<string, unknown>,
  secrets: RecordedSecretValues,
  corroborationSource: Record<string, unknown> = send,
  spelledKeys?: ReadonlySet<string>,
  resourceType?: string
): { properties: Record<string, unknown>; unpreservablePaths: string[] } {
  if (!holdsMaskLeaf(send)) return { properties: send, unpreservablePaths: [] };
  const unpreservablePaths: string[] = [];
  let changed = false;
  const walk = (
    value: unknown,
    corr: unknown,
    live: unknown,
    path: (string | number)[]
  ): unknown => {
    if (isMaskLeaf(value)) {
      if (live === undefined) {
        unpreservablePaths.push(renderRevertPath(path));
        return value;
      }
      changed = true;
      if (typeof live === 'string') recordMaskOnlyValue(secrets, live);
      else recordMaskOnlyLiveSubtree(live, secrets, spelledKeys);
      return live;
    }
    if (Array.isArray(value)) {
      const corrItems =
        Array.isArray(corr) && corr.length === value.length
          ? (corr as readonly unknown[])
          : undefined;
      const liveItems =
        corrItems === undefined
          ? undefined
          : pairedLiveItems(
              corrItems,
              live,
              isMaskLeaf,
              holdsMaskLeaf,
              false,
              statusCodeKeyedListAt(resourceType, path)
            );
      return value.map((item, i) => walk(item, corrItems?.[i], liveItems?.[i], [...path, i]));
    }
    if (value !== null && typeof value === 'object') {
      if (!hasPlainPrototype(value)) {
        // A mask inside a non-plain object is unreachable here: refuse, never send `***`.
        if (holdsMaskLeaf(value)) unpreservablePaths.push(renderRevertPath(path));
        return value;
      }
      const liveObject = isPlainRecord(live) ? live : undefined;
      const corrObject = isPlainRecord(corr) ? corr : undefined;
      // Null prototype: an own `__proto__` key would otherwise set the prototype and be dropped.
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = walk(
          v,
          corrObject === undefined ? undefined : ownValue(corrObject, k),
          liveObject === undefined ? undefined : ownValue(liveObject, k),
          [...path, k]
        );
      }
      return out;
    }
    return value;
  };
  const properties = walk(send, corroborationSource, awsProperties, []) as Record<string, unknown>;
  if (!changed && unpreservablePaths.length === 0) return { properties: send, unpreservablePaths };
  return { properties, unpreservablePaths };
}
