import { SECRET_MASK } from './pairs.js';
import { anchorSignature, unkeyedArrayPairsByAnchors } from './anchors.js';
import { identityKeyFor } from './identity-keys.js';
import { dynamicReferenceTokens } from './redact-path/reference-tokens.js';
import { mentionsMask } from './recorded-secrecy.js';
import { hasPlainPrototype } from './redact-path/json-equality.js';
import { isDynamicReferenceString, isPlainObject } from './rules.js';
import { singleSpanFrame } from './positions.js';

type Bag = Record<string, unknown>;

/** The pairs of one call: without them each level of a nested list is paired again and again. */
export type Pairs = Map<unknown, Map<unknown, number[] | undefined>>;

/**
 * The live index of each declared element, whatever order AWS returns. `undefined` unless each has
 * exactly one candidate, because a wrong pair saves a secret in clear.
 */
export function pairListByContent(
  live: readonly unknown[],
  declared: readonly unknown[],
  known: Pairs = new Map()
): number[] | undefined {
  let ofLive = known.get(live);
  if (ofLive === undefined) known.set(live, (ofLive = new Map()));
  if (!ofLive.has(declared)) ofLive.set(declared, pairOnce(live, declared, known));
  return ofLive.get(declared);
}

function pairOnce(
  live: readonly unknown[],
  declared: readonly unknown[],
  known: Pairs
): number[] | undefined {
  if (live.length !== declared.length || live.length < 2) return undefined;
  if (![...live, ...declared].every(isBag)) return undefined;
  // A mask matches anything, so it tells no element apart.
  if (someText(declared, mentionsMask)) return undefined;
  // Which part of the live text is which secret is not known, so no copy of one could be found.
  if (someText(declared, (text) => dynamicReferenceTokens(text).length > 1)) return undefined;
  const pairs: number[] = [];
  const taken = new Set<number>();
  const mayHold = candidateIndex(live);
  for (const element of declared) {
    let only: number | undefined;
    for (const i of mayHold(element)) {
      if (!contains(live[i], element, known)) continue;
      if (only !== undefined) return undefined;
      only = i;
    }
    if (only === undefined || taken.has(only)) return undefined;
    taken.add(only);
    pairs.push(only);
  }
  // AWS may reorder an inner list too, so elements that differ only in its order are not told apart.
  const withReference = declared.filter(holdsReference);
  // A number or an empty text alone does not say which element is which.
  const isLiteral = (text: string): boolean => !isDynamicReferenceString(text);
  if (!withReference.every((item) => someText(item, isLiteral))) return undefined;
  const signatures = withReference.map(anchorSignature);
  if (new Set(signatures).size < signatures.length) return undefined;
  // A secret that moved to a sibling stands at a member the sibling does not declare.
  const secretPlaces = new Set<string>();
  eachText(declared, (text, at) => {
    if (isDynamicReferenceString(text)) secretPlaces.add(at);
  });
  let isMoved = false;
  declared.forEach((element, i) =>
    eachUndeclaredText(live[pairs[i]!], element, known, (_, at) => {
      isMoved ||= secretPlaces.has(`/*${at}`);
    })
  );
  return isMoved ? undefined : pairs;
}

/**
 * The items of `live` that can hold a declared element: those with its rarest literal at the same
 * place. Testing every pair instead blocks the event loop on a long list.
 */
function candidateIndex(live: readonly unknown[]): (element: unknown) => Iterable<number> {
  const holders = new Map<string, Map<unknown, Set<number>>>();
  live.forEach((item, i) =>
    eachLiteral(item, (literal, at) => {
      let byLiteral = holders.get(at);
      if (byLiteral === undefined) holders.set(at, (byLiteral = new Map()));
      const own = byLiteral.get(literal);
      if (own === undefined) byLiteral.set(literal, new Set([i]));
      else own.add(i);
    })
  );
  return (element) => {
    let rarest: ReadonlySet<number> | undefined;
    eachLiteral(element, (literal, at) => {
      if (typeof literal === 'string' && isDynamicReferenceString(literal)) return;
      const own = holders.get(at)?.get(literal) ?? new Set<number>();
      if (rarest === undefined || own.size < rarest.size) rarest = own;
    });
    return rarest ?? live.keys();
  };
}

/**
 * `live` with a mask on each undeclared text, in a list paired by content, that shows what stands
 * at a declared reference. It needs the raw values: run it before a pass puts a reference back.
 */
export function withReferenceCopiesMasked(
  live: unknown,
  source: unknown,
  listKeys?: readonly string[],
  known: Pairs = new Map()
): unknown {
  if (Array.isArray(live) && Array.isArray(source)) {
    const key = identityKeyFor(live, source, listKeys);
    if (key !== undefined) {
      const byIdentity = new Map(source.map((item) => [(item as Bag)[key], item as unknown]));
      return mapped(live, (item) =>
        withReferenceCopiesMasked(item, byIdentity.get((item as Bag)[key]), listKeys, known)
      );
    }
    if (unkeyedArrayPairsByAnchors(live, source)) {
      return mapped(live, (item, i) => withReferenceCopiesMasked(item, source[i], listKeys, known));
    }
    const order = pairListByContent(live, source, known);
    if (order === undefined) return live;
    const secrets = new Set<string>();
    source.forEach((item, i) => collectReferenceValues(live[order[i]!], item, known, secrets));
    const isCopy = (text: string): boolean =>
      [...secrets].some((secret) => text.includes(secret) || text.includes(escaped(secret)));
    return mapped(live, (item, i) =>
      mapUndeclaredTexts(item, source[order.indexOf(i)], known, isCopy)
    );
  }
  if (!isBag(live) || !isPlainObject(source)) return live;
  return mappedBag(live, (child, key) =>
    withReferenceCopiesMasked(child, ownMember(source, key), listKeys, known)
  );
}

const ownMember = (bag: unknown, key: string): unknown =>
  isPlainObject(bag) && Object.hasOwn(bag, key) ? bag[key] : undefined;

function mapped(
  list: readonly unknown[],
  next: (item: unknown, i: number) => unknown
): readonly unknown[] {
  const out = list.map(next);
  return out.every((item, i) => item === list[i]) ? list : out;
}

function mappedBag(bag: Bag, next: (child: unknown, key: string) => unknown): Bag {
  const out = Object.create(null) as Bag;
  for (const [key, child] of Object.entries(bag)) out[key] = next(child, key);
  return Object.entries(bag).every(([key, child]) => out[key] === child) ? bag : out;
}

export function escaped(text: string): string {
  return JSON.stringify(text).slice(1, -1);
}

function isBag(value: unknown): value is Bag {
  return isPlainObject(value) && hasPlainPrototype(value);
}

const holdsReference = (value: unknown): boolean => someText(value, isDynamicReferenceString);

function someText(value: unknown, test: (text: string) => boolean): boolean {
  let isFound = false;
  eachText(value, (text) => {
    isFound ||= test(text);
  });
  return isFound;
}

/** `at` names a place whatever the index in each list on the way. */
function eachText(value: unknown, visit: (text: string, at: string) => void, at = ''): void {
  if (typeof value === 'string') {
    if (value !== '') visit(value, at);
  } else if (Array.isArray(value)) {
    for (const item of value) eachText(item, visit, `${at}/*`);
  } else if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) eachText(child, visit, placeBelow(at, key));
  }
}

/** Every scalar but `NaN`, which equals nothing. `at` is as in `eachText`. */
function eachLiteral(value: unknown, visit: (literal: unknown, at: string) => void, at = ''): void {
  if (Array.isArray(value)) {
    for (const item of value) eachLiteral(item, visit, `${at}/*`);
  } else if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value))
      eachLiteral(child, visit, placeBelow(at, key));
  } else if (!Number.isNaN(value)) {
    visit(value, at);
  }
}

const placeBelow = (at: string, key: string): string => `${at}/${JSON.stringify(key)}`;

/** The live partner index of each declared item, in a list `contains` accepted. */
function innerOrder(
  live: readonly unknown[],
  declared: readonly unknown[],
  known: Pairs
): number[] {
  return declared.every((item, i) => contains(live[i], item, known))
    ? declared.map((_, i) => i)
    : (pairListByContent(live, declared, known) ?? []);
}

function eachUndeclaredText(
  live: unknown,
  declared: unknown,
  known: Pairs,
  visit: (text: string, at: string) => void,
  at = ''
): void {
  if (declared === undefined) {
    eachText(live, visit, at);
  } else if (Array.isArray(live) && Array.isArray(declared)) {
    const order = innerOrder(live, declared, known);
    live.forEach((item, i) =>
      eachUndeclaredText(item, declared[order.indexOf(i)], known, visit, `${at}/*`)
    );
  } else if (isBag(live) && isPlainObject(declared)) {
    for (const [key, child] of Object.entries(live)) {
      eachUndeclaredText(child, ownMember(declared, key), known, visit, placeBelow(at, key));
    }
  }
}

function mapUndeclaredTexts(
  live: unknown,
  declared: unknown,
  known: Pairs,
  isCopy: (text: string) => boolean
): unknown {
  if (typeof live === 'string') {
    return declared === undefined && live !== '' && isCopy(live) ? SECRET_MASK : live;
  }
  if (Array.isArray(live)) {
    const list = Array.isArray(declared) ? declared : [];
    const order = list.length === 0 ? [] : innerOrder(live, list, known);
    return mapped(live, (item, i) =>
      mapUndeclaredTexts(item, list[order.indexOf(i)], known, isCopy)
    );
  }
  if (!isBag(live)) return live;
  return mappedBag(live, (child, key) =>
    mapUndeclaredTexts(child, ownMember(declared, key), known, isCopy)
  );
}

function collectReferenceValues(
  live: unknown,
  declared: unknown,
  known: Pairs,
  into: Set<string>
): void {
  if (typeof declared === 'string') {
    if (!isDynamicReferenceString(declared) || typeof live !== 'string') return;
    if (live === '' || live === declared || mentionsMask(live)) return;
    into.add(singleSpanFrame(live, declared)?.middle || live);
  } else if (Array.isArray(declared) && Array.isArray(live)) {
    const order = innerOrder(live, declared, known);
    declared.forEach((item, i) => collectReferenceValues(live[order[i]!], item, known, into));
  } else if (isPlainObject(declared) && isPlainObject(live)) {
    for (const [key, child] of Object.entries(declared)) {
      collectReferenceValues(live[key], child, known, into);
    }
  }
}

/** Whether `live` holds all `declared` says; AWS may add members. */
function contains(live: unknown, declared: unknown, known: Pairs): boolean {
  if (typeof declared === 'string' && isDynamicReferenceString(declared)) {
    return typeof live === 'string';
  }
  if (Array.isArray(declared)) {
    if (!Array.isArray(live) || live.length !== declared.length) return false;
    return (
      declared.every((item, i) => contains(live[i], item, known)) ||
      pairListByContent(live, declared, known) !== undefined
    );
  }
  if (isPlainObject(declared)) {
    return (
      isBag(live) &&
      Object.entries(declared).every(
        ([key, value]) => Object.hasOwn(live, key) && contains(live[key], value, known)
      )
    );
  }
  return live === declared;
}
