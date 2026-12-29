import { isSingleDynamicReferenceToken, isPlainObject, isDynamicReferenceString } from './rules.js';
import {
  spanNamesResolvableService,
  POSITION_UNCERTIFIED,
  type DerivedNeedleCollector,
  learnWholeTokenNeedle,
  POSITION_DECIDED,
  learnMixedLeafNeedle,
  unkeyedArrayPairsByAnchors,
} from './anchors.js';
import { SECRET_MASK, type RecordedSecretValues } from './pairs.js';
import {
  hasPlainPrototype,
  subtreeHasDynamicReference,
  mixedLeafMayCarryPublicReference,
  RENDERED_DEFINITION_KEYS,
  definitionSourceCarriesSecret,
  sentinelDefinitionOf,
  someKeyIsUnspelled,
  collectObjectKeys,
  alignedSecretLeaf,
  replaceAtPath,
  type SentinelDefinition,
} from './redact-path.js';
import { wholeStringLeavesOf } from './mask-only.js';
import { identityKeyFor } from './identity-keys.js';
import { pairListByContent } from './list-content-pairing.js';

function renderedDefinitionLiterals(source: Record<string, unknown>): {
  strings: Set<string>;
  scalars: Set<unknown>;
  keys: Set<string>;
  sentinel: SentinelDefinition | undefined;
} {
  const keep = new Set<string>();
  const scalarKeep = new Set<unknown>();
  const keyKeep = new Set<string>();
  const subs = source['DefinitionSubstitutions'];
  const scalars: Array<[string, string]> = [];
  if (isPlainObject(subs)) {
    for (const [name, value] of Object.entries(subs)) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        scalars.push([name, String(value)]);
        if (typeof value === 'string') keep.add(value);
        addScalarSpelling(scalarKeep, value);
      }
    }
  }
  const bodies: string[] = [];
  for (const key of ['DefinitionString', 'Definition']) {
    if (!Object.hasOwn(source, key)) continue;
    const body = source[key];
    if (typeof body === 'string') bodies.push(body);
    else if (isPlainObject(body)) bodies.push(JSON.stringify(body));
  }
  for (const body of bodies) {
    let rendered = body;
    for (const [name, value] of scalars) rendered = rendered.split(`\${${name}}`).join(value);
    // Keep the unrendered body too: AWS can store it unsubstituted, so a readback may still spell
    // `${name}`.
    for (const text of rendered === body ? [body] : [body, rendered]) {
      keep.add(text);
      try {
        const parsed = JSON.parse(text) as unknown;
        for (const leaf of wholeStringLeavesOf(parsed)) keep.add(leaf);
        collectScalarLeaves(parsed, scalarKeep);
        collectObjectKeys(parsed, keyKeep);
      } catch {
        // Not JSON: the text above is all it spells.
      }
    }
  }
  const sentinel = sentinelDefinitionOf(source);
  if (sentinel !== undefined) {
    for (const leaf of sentinel.strings) keep.add(leaf);
    for (const leaf of sentinel.secretLeaves)
      if (leaf.asWritten !== undefined) keep.add(leaf.asWritten);
    for (const leaf of sentinel.scalars) scalarKeep.add(leaf);
    for (const key of sentinel.keys) keyKeep.add(key);
  }
  return { strings: keep, scalars: scalarKeep, keys: keyKeep, sentinel };
}

/** A bare readback value at a secret position is the secret, whatever literal it happens to equal. */
function certifiedAtSecretPosition(value: unknown, rendered: ReadonlySet<string>): boolean {
  if (typeof value === 'symbol') return true;
  if (typeof value !== 'string') return false;
  if (isSingleDynamicReferenceToken(value) && spanNamesResolvableService(value)) return true;
  return (
    (value.includes('{{resolve:') || value.includes(SECRET_MASK) || value.includes('${')) &&
    rendered.has(value)
  );
}

function addScalarSpelling(into: Set<unknown>, value: string | number | boolean): void {
  if (typeof value !== 'string') {
    into.add(value);
    return;
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    if (typeof parsed === 'number' || typeof parsed === 'boolean') into.add(parsed);
  } catch {
    // Not a JSON scalar: it can only be read back as a string.
  }
}

function collectScalarLeaves(value: unknown, into: Set<unknown>): void {
  if (typeof value === 'number' || typeof value === 'boolean') {
    into.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectScalarLeaves(item, into);
  } else if (isPlainObject(value)) {
    for (const item of Object.values(value)) collectScalarLeaves(item, into);
  }
}

/**
 * Mask, never substitute the source: unpaired positions would fabricate a baseline that `cdkd
 * drift --revert` pushes to AWS.
 */
function refuseUncertifiedSubtree(
  value: unknown,
  sourceLiterals: ReadonlySet<string>,
  mark: boolean | undefined,
  scalarLiterals?: ReadonlySet<unknown>,
  seen: Map<object, unknown> = new Map()
): unknown {
  if (
    scalarLiterals !== undefined &&
    (typeof value === 'number' || typeof value === 'boolean') &&
    !scalarLiterals.has(value)
  ) {
    return mark ? POSITION_UNCERTIFIED : SECRET_MASK;
  }
  if (typeof value === 'string') {
    // Keep only a WHOLE token: a leaf merely containing one can be mostly decrypted secret.
    if (
      (isSingleDynamicReferenceToken(value) && spanNamesResolvableService(value)) ||
      sourceLiterals.has(value)
    ) {
      return value;
    }
    if (value === '') return value;
    return mark ? POSITION_UNCERTIFIED : SECRET_MASK;
  }
  if (value === null || typeof value !== 'object') return value;
  // Memoize the masked COPY before descending: returning the original on a revisit leaks plaintext
  // through shared or cyclic nodes.
  const memo = seen.get(value);
  if (memo !== undefined) return memo;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const item of value)
      out.push(refuseUncertifiedSubtree(item, sourceLiterals, mark, scalarLiterals, seen));
    return out;
  }
  if (isPlainObject(value) && hasPlainPrototype(value)) {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    seen.set(value, out);
    for (const [k, v] of Object.entries(value)) {
      out[k] = refuseUncertifiedSubtree(v, sourceLiterals, mark, scalarLiterals, seen);
    }
    return out;
  }
  // Binary (e.g. SecretBinary) serializes to the secret in the clear, so mask it.
  if (ArrayBuffer.isView(value)) return mark ? POSITION_UNCERTIFIED : SECRET_MASK;
  // Keep non-plain objects (Date) by identity: rebuilding one from its own keys yields `{}`.
  seen.set(value, value);
  return value;
}

function refuseAgainstSource(
  bag: unknown,
  source: unknown,
  failClosed: boolean | undefined,
  mark: boolean | undefined
): unknown {
  // Mask only when the caller declares a drift baseline; neither the rules nor an empty secrets
  // map implies it.
  if (failClosed !== true) return bag;
  return refuseUncertifiedSubtree(bag, wholeStringLeavesOf(source), mark);
}

function unpairedSourceCarriesReference(
  source: readonly unknown[],
  key: string,
  bagIdentities: ReadonlySet<unknown>
): boolean {
  return source.some(
    (item) =>
      !bagIdentities.has((item as Record<string, unknown>)[key]) && subtreeHasDynamicReference(item)
  );
}

export function refuseUncertifiedReadbackPositions(
  bag: unknown,
  source: unknown,
  secrets: RecordedSecretValues,
  failClosed?: boolean,
  learn?: DerivedNeedleCollector,
  // Mark mode: same shape, decided positions marked, bag values elsewhere. `learn` only collects
  // needles and changes no verdict.
  mark?: boolean,
  listKeys?: readonly string[]
): unknown {
  if (bag === SECRET_MASK) return mark ? POSITION_DECIDED : bag;
  // The string check on `bag` stops a container being replaced by a scalar, which fabricates a
  // baseline.
  if (isDynamicReferenceString(source) && typeof bag === 'string') {
    if (isSingleDynamicReferenceToken(source)) {
      if (learn) learnWholeTokenNeedle(learn, bag, source);
      return mark ? POSITION_DECIDED : source;
    }
    // Mark as decided, or a derived needle coinciding with the literal text would splice an
    // expression into it.
    if (mixedLeafMayCarryPublicReference(source, secrets, bag)) {
      return mark ? POSITION_DECIDED : bag;
    }
    if (learn) learnMixedLeafNeedle(learn, bag, source);
    return mark ? POSITION_DECIDED : source;
  }
  // Must run before the reference-only early return: a `***` source carries no reference, yet the
  // rendered readback holds the secret.
  if (
    failClosed === true &&
    isPlainObject(bag) &&
    hasPlainPrototype(bag) &&
    isPlainObject(source) &&
    Object.keys(bag).some((k) => RENDERED_DEFINITION_KEYS.has(k)) &&
    definitionSourceCarriesSecret(source)
  ) {
    const keep = renderedDefinitionLiterals(source);
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    const rest: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(bag)) if (!RENDERED_DEFINITION_KEYS.has(k)) rest[k] = v;
    const walkedRest = refuseUncertifiedReadbackPositions(
      rest,
      source,
      secrets,
      failClosed,
      learn,
      mark,
      listKeys
    ) as Record<string, unknown>;
    for (const [k, v] of Object.entries(bag)) {
      if (!RENDERED_DEFINITION_KEYS.has(k)) {
        out[k] = walkedRest[k];
        continue;
      }
      // A secret in a state name reads back as a key, which no walk masks, so mask the whole
      // value.
      if (someKeyIsUnspelled(v, (key) => keep.keys.has(key))) {
        out[k] = mark ? POSITION_UNCERTIFIED : SECRET_MASK;
        continue;
      }
      const walked = Object.hasOwn(source, k)
        ? refuseUncertifiedReadbackPositions(
            v,
            source[k],
            secrets,
            failClosed,
            learn,
            mark,
            listKeys
          )
        : v;
      // Mask secret positions before consulting the position-free literal sets: a secret can equal
      // a literal spelled elsewhere.
      let positioned: unknown = walked;
      let misaligned = false;
      for (const leaf of keep.sentinel?.secretLeaves ?? []) {
        const at = alignedSecretLeaf(positioned, leaf);
        if (at === undefined) {
          misaligned = true;
          break;
        }
        if (!certifiedAtSecretPosition(at.value, keep.strings)) {
          positioned = replaceAtPath(
            positioned,
            leaf.path,
            mark ? POSITION_UNCERTIFIED : SECRET_MASK
          );
        }
      }
      if (misaligned) {
        out[k] = mark ? POSITION_UNCERTIFIED : SECRET_MASK;
        continue;
      }
      // Pass `mark`: a literal `***` in mark mode reads as undecided, and the merge then restores
      // the raw plaintext.
      out[k] = refuseUncertifiedSubtree(positioned, keep.strings, mark, keep.scalars);
    }
    return out;
  }
  if (!subtreeHasDynamicReference(source)) return bag;
  // `hasPlainPrototype` is required: a `Date` passes isPlainObject and would be rebuilt as `{}`.
  if (isPlainObject(bag) && hasPlainPrototype(bag) && isPlainObject(source)) {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(bag)) {
      out[k] = Object.hasOwn(source, k)
        ? refuseUncertifiedReadbackPositions(
            v,
            source[k],
            secrets,
            failClosed,
            learn,
            mark,
            listKeys
          )
        : v;
    }
    return out;
  }
  if (Array.isArray(bag) && Array.isArray(source)) {
    const key = identityKeyFor(bag, source, listKeys);
    if (key === undefined) {
      const isAnchored = unkeyedArrayPairsByAnchors(bag, source);
      const order = isAnchored ? source.map((_, i) => i) : pairListByContent(bag, source);
      if (order === undefined) return refuseAgainstSource(bag, source, failClosed, mark);
      return bag.map((item, i) => {
        const partner = source[order.indexOf(i)];
        const walked = refuseUncertifiedReadbackPositions(
          item,
          partner,
          secrets,
          failClosed,
          learn,
          mark,
          listKeys
        );
        // A text the item does not declare can be a secret from before a rotation.
        return isAnchored ? walked : refuseAgainstSource(walked, partner, failClosed, mark);
      });
    }
    const sourceByIdentity = new Map<string, unknown>();
    for (const item of source) {
      sourceByIdentity.set((item as Record<string, unknown>)[key] as string, item);
    }
    const bagIdentities = new Set(
      bag.map((item) => (item as Record<string, unknown>)[key] as string)
    );
    const orphanedReference = unpairedSourceCarriesReference(source, key, bagIdentities);
    // Built once: rebuilding the literal set per element is quadratic.
    const orphanLiterals =
      orphanedReference && failClosed === true ? wholeStringLeavesOf(source) : undefined;
    return bag.map((item) => {
      const partner = sourceByIdentity.get((item as Record<string, unknown>)[key] as string);
      return partner === undefined
        ? orphanLiterals !== undefined
          ? refuseUncertifiedSubtree(item, orphanLiterals, mark)
          : item
        : refuseUncertifiedReadbackPositions(
            item,
            partner,
            secrets,
            failClosed,
            learn,
            mark,
            listKeys
          );
    });
  }
  return refuseAgainstSource(bag, source, failClosed, mark);
}
