import { SECRET_MASK } from './pairs.js';
import { anchorSignature } from './anchors.js';
import { mentionsMask } from './recorded-secrecy.js';
import { hasPlainPrototype } from './redact-path/json-equality.js';
import { isDynamicReferenceString, isPlainObject } from './rules.js';
import { singleSpanFrame } from './positions.js';

type Bag = Record<string, unknown>;

/**
 * Which live element holds what each declared one says, whatever order AWS returns them in: index
 * `i` of the result is the live index of `declared[i]`. `undefined` unless every element has
 * exactly one candidate, because a wrong pair saves a secret in clear.
 */
export function pairListByContent(
  live: readonly unknown[],
  declared: readonly unknown[]
): number[] | undefined {
  if (live.length !== declared.length || live.length < 2) return undefined;
  if (![...live, ...declared].every(isBag)) return undefined;
  // A mask matches anything, so it tells no element apart.
  if (someText(declared, mentionsMask)) return undefined;
  const pairs: number[] = [];
  for (const element of declared) {
    const candidates = live.flatMap((item, i) => (contains(item, element) ? [i] : []));
    const [only] = candidates;
    if (only === undefined || candidates.length > 1 || pairs.includes(only)) return undefined;
    pairs.push(only);
  }
  // AWS may reorder an inner list too, so elements that differ only in its order are not told apart.
  const signatures = declared.filter(holdsReference).map(anchorSignature);
  if (new Set(signatures).size < signatures.length) return undefined;
  // A secret that moved to a sibling stands at a member the sibling does not declare.
  const secretPlaces = new Set<string>();
  eachText(declared, (text, at) => {
    if (isDynamicReferenceString(text)) secretPlaces.add(at);
  });
  let isMoved = false;
  declared.forEach((element, i) =>
    eachUndeclaredText(live[pairs[i]!], element, (_, at) => {
      isMoved ||= secretPlaces.has(`/*${at}`);
    })
  );
  return isMoved ? undefined : pairs;
}

/**
 * `live` with a mask on each text its declaration does not spell and that shows what stands at a
 * declared reference: AWS can return one value under two names. `order` is of `pairListByContent`.
 */
export function withReferenceCopiesMasked(
  live: readonly unknown[],
  declared: readonly unknown[],
  order: readonly number[]
): unknown[] {
  const secrets = new Set<string>();
  declared.forEach((element, i) => collectReferenceValues(live[order[i]!], element, secrets));
  const isCopy = (text: string): boolean =>
    [...secrets].some((secret) => text.includes(secret) || text.includes(escaped(secret)));
  if (secrets.size === 0) return [...live];
  return live.map((item, i) => mapUndeclaredTexts(item, declared[order.indexOf(i)], isCopy));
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

const placeBelow = (at: string, key: string): string => `${at}/${JSON.stringify(key)}`;

/** The live partner index of each declared item, in a list `contains` accepted. */
function innerOrder(live: readonly unknown[], declared: readonly unknown[]): number[] {
  return declared.every((item, i) => contains(live[i], item))
    ? declared.map((_, i) => i)
    : (pairListByContent(live, declared) ?? []);
}

function eachUndeclaredText(
  live: unknown,
  declared: unknown,
  visit: (text: string, at: string) => void,
  at = ''
): void {
  if (declared === undefined) {
    eachText(live, visit, at);
  } else if (Array.isArray(live) && Array.isArray(declared)) {
    const order = innerOrder(live, declared);
    live.forEach((item, i) =>
      eachUndeclaredText(item, declared[order.indexOf(i)], visit, `${at}/*`)
    );
  } else if (isBag(live) && isPlainObject(declared)) {
    for (const [key, child] of Object.entries(live)) {
      const own = Object.hasOwn(declared, key) ? declared[key] : undefined;
      eachUndeclaredText(child, own, visit, placeBelow(at, key));
    }
  }
}

function mapUndeclaredTexts(
  live: unknown,
  declared: unknown,
  isCopy: (text: string) => boolean
): unknown {
  if (typeof live === 'string') {
    return declared === undefined && live !== '' && isCopy(live) ? SECRET_MASK : live;
  }
  if (Array.isArray(live)) {
    const order = Array.isArray(declared) ? innerOrder(live, declared) : [];
    return live.map((item, i) =>
      mapUndeclaredTexts(
        item,
        Array.isArray(declared) ? declared[order.indexOf(i)] : undefined,
        isCopy
      )
    );
  }
  if (!isBag(live)) return live;
  const out = Object.create(null) as Bag;
  for (const [key, child] of Object.entries(live)) {
    const own = isPlainObject(declared) && Object.hasOwn(declared, key) ? declared[key] : undefined;
    out[key] = mapUndeclaredTexts(child, own, isCopy);
  }
  return out;
}

function collectReferenceValues(live: unknown, declared: unknown, into: Set<string>): void {
  if (typeof declared === 'string') {
    if (!isDynamicReferenceString(declared) || typeof live !== 'string') return;
    // An earlier pass may have put the reference back already.
    if (live === '' || live === declared || mentionsMask(live)) return;
    into.add(singleSpanFrame(live, declared)?.middle || live);
  } else if (Array.isArray(declared) && Array.isArray(live)) {
    const order = innerOrder(live, declared);
    declared.forEach((item, i) => collectReferenceValues(live[order[i]!], item, into));
  } else if (isPlainObject(declared) && isPlainObject(live)) {
    for (const [key, child] of Object.entries(declared)) {
      collectReferenceValues(live[key], child, into);
    }
  }
}

/** Whether `live` holds all `declared` says; AWS may add members. */
function contains(live: unknown, declared: unknown): boolean {
  if (typeof declared === 'string' && isDynamicReferenceString(declared)) {
    return typeof live === 'string';
  }
  if (Array.isArray(declared)) {
    if (!Array.isArray(live) || live.length !== declared.length) return false;
    return (
      declared.every((item, i) => contains(live[i], item)) ||
      pairListByContent(live, declared) !== undefined
    );
  }
  if (isPlainObject(declared)) {
    return (
      isBag(live) &&
      Object.entries(declared).every(
        ([key, value]) => Object.hasOwn(live, key) && contains(live[key], value)
      )
    );
  }
  return live === declared;
}
