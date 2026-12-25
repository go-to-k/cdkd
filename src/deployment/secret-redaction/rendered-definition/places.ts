import { SECRET_MASK } from '../pairs.js';
import { isMaskLeaf, mentionsDynamicReference } from '../recorded-secrecy.js';
import { hasPlainPrototype } from '../redact-path/json-equality.js';
import { isPlainObject } from '../rules.js';
import {
  MARK,
  MARKS,
  type Bag,
  type MarkedSecret,
  type MarkedDefinition,
  partsBetween,
  isMarked,
  spelled,
  isAddedList,
} from './marked-text.js';

/** Whether `held` spells every public value of `marked`, so both list the same items in one order. */
function pairs(marked: unknown, held: unknown): boolean {
  if (typeof marked === 'string' && marked.includes(MARK)) return true;
  if (Array.isArray(marked)) {
    return (
      Array.isArray(held) &&
      held.length === marked.length &&
      marked.every((item, i) => pairs(item, held[i]))
    );
  }
  if (isPlainObject(marked)) {
    return (
      isPlainObject(held) &&
      Object.entries(marked).every(
        ([key, child]) =>
          key.includes(MARK) || (Object.hasOwn(held, key) && pairs(child, held[key]))
      )
    );
  }
  return marked === held;
}

interface Placed {
  readonly value: unknown;
  /** Whether the value itself shows that it stands at the marked place. */
  readonly sure: boolean;
}

const MASKED: Placed = { value: SECRET_MASK, sure: false };

/**
 * The record's own spelling, where that resolves to what the service holds; else the mask.
 *
 * @internal Exported for its unit tests.
 */
export function placedLeaf(
  marked: string,
  held: unknown,
  secrets: readonly MarkedSecret[],
  secretTexts: readonly string[] | undefined
): Placed {
  if (isMaskLeaf(held)) return { value: held, sure: true };
  if (typeof held !== 'string') return MASKED;
  const found = [...marked.matchAll(MARKS)].map((match) => secrets[Number(match[1])]!);
  if (held === spelled(marked, secrets, (secret) => secret.placeholder))
    return { value: held, sure: true };
  const recorded = spelled(marked, secrets, (secret) => secret.text);
  if (recorded === undefined) return MASKED;
  if (held === recorded) return { value: held, sure: true };
  if (found.length !== 1 || mentionsDynamicReference(held)) return MASKED;
  const [before, after] = marked.split(MARKS).filter((_, i) => i % 2 === 0) as [string, string];
  if (held.length <= before.length + after.length) return MASKED;
  const value = held.slice(before.length, held.length - after.length);
  const isSpelled =
    held.startsWith(before) &&
    held.endsWith(after) &&
    // The reference resolves to the text as sent, which an escape makes another one.
    JSON.stringify(value) === `"${value}"` &&
    secretTexts?.includes(value) !== false;
  return isSpelled ? { value: recorded, sure: true } : MASKED;
}

/** Whether `held` holds nothing at a place `marked` does not have. */
export function hasOnlyPlacesOf(marked: unknown, held: unknown): boolean {
  if (typeof marked === 'string' && marked.includes(MARK)) return true;
  if (Array.isArray(held)) {
    return (
      Array.isArray(marked) &&
      held.length <= marked.length &&
      held.every((item, i) => hasOnlyPlacesOf(marked[i], item))
    );
  }
  if (typeof held === 'object') {
    return (
      isPlainObject(marked) &&
      Object.entries(held as Bag).every(
        ([key, child]) =>
          isAddedList(key, child) ||
          (Object.hasOwn(marked, key) && hasOnlyPlacesOf(marked[key], child))
      )
    );
  }
  return marked === null || typeof marked !== 'object';
}

export type Path = readonly (string | number)[];

/** A place of a recorded definition that holds a secret. */
export interface SecretPlace {
  readonly path: Path;
  /** The texts around its secrets. */
  readonly literals: readonly string[];
  /** Texts there that show no secret: the reference, or a placeholder the service left. */
  readonly harmless?: readonly (string | undefined)[];
  /** What the record resolves to there. */
  readonly expected?: unknown;
}

export function childAt(value: unknown, segment: string | number): unknown {
  if (Array.isArray(value)) return typeof segment === 'number' ? value[segment] : undefined;
  return isPlainObject(value) && Object.hasOwn(value, segment) ? value[segment] : undefined;
}

export const valueAt = (value: unknown, path: Path): unknown => path.reduce(childAt, value);

/** Calls `visit` with each text, number and boolean, and each key as a text of its own. */
export function eachText(
  value: unknown,
  visit: (text: string, path: Path, isKey: boolean) => void,
  path: Path = []
): void {
  if (value === null || value === undefined || value === '') return;
  if (typeof value !== 'object') {
    visit(String(value), path, false);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => eachText(item, visit, [...path, i]));
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (isAddedList(key, child)) continue;
    visit(key, [...path, key], true);
    eachText(child, visit, [...path, key]);
  }
}

/**
 * Whether `held`, read back in a definition, shows a text that may be a secret which left its
 * place: the service holds a renamed or copied state under keys the record does not have.
 */
export interface MayShowASecret {
  (recorded: unknown, held: unknown): boolean;
  /** The same of a key of the readback. */
  key(text: string): boolean;
}

export function strayTextTest(
  places: readonly SecretPlace[],
  isPublic: (text: string) => boolean,
  live: unknown
): MayShowASecret {
  const needles = new Set<string>();
  /** Some place holds what the record cannot vouch for. */
  let isOpen = false;
  /** Some place does not hold its secret any more. */
  let isLost = false;
  for (const { path, literals, harmless = [], expected } of places) {
    const held = valueAt(live, path);
    if (isMaskLeaf(held)) continue;
    if (held === null || held === undefined || typeof held === 'object') {
      isLost = true;
      continue;
    }
    const text = String(held);
    if (harmless.includes(text)) continue;
    const parts = partsBetween(
      text,
      literals.filter((literal, i) => literal !== '' || i === 0 || i === literals.length - 1)
    );
    if (parts === undefined) needles.add(text);
    else for (const { start, end } of parts) needles.add(text.slice(start, end));
    if (parts !== undefined && held === expected) continue;
    isOpen = true;
    if (parts === undefined || isPublic(text)) isLost = true;
  }
  needles.delete('');
  const isStray = (text: string, isAdded: boolean): boolean =>
    !isPublic(text) &&
    !isMaskLeaf(text) &&
    (isLost ||
      (isOpen && isAdded) ||
      [...needles].some(
        // Fewer characters of a longer secret than this tell nothing.
        (needle) => text.includes(needle) || (text.length > 2 && needle.includes(text))
      ));
  const test = (recorded: unknown, held: unknown): boolean => {
    let isFound = false;
    eachText(held, (text, below) => {
      const listsMatch = below.every((segment, i) => {
        if (typeof segment !== 'number') return true;
        const [was, now] = [recorded, held].map((side) => valueAt(side, below.slice(0, i)));
        return Array.isArray(was) && Array.isArray(now) && was.length === now.length;
      });
      const was = valueAt(recorded, below);
      const isAdded = !listsMatch || was === undefined || was === null || typeof was === 'object';
      if (isStray(text, isAdded)) isFound = true;
    });
    return isFound;
  };
  return Object.assign(test, { key: (text: string) => isStray(text, true) });
}

/** The secret places of a marked definition, and whether a text is one of its public ones. */
export function placesOfMarked(
  marked: MarkedDefinition,
  expected?: unknown
): { places: SecretPlace[]; texts: Set<string> } {
  const places: SecretPlace[] = [];
  const texts = new Set<string>();
  eachText(marked.parsed, (text, path) => {
    if (!text.includes(MARK)) {
      texts.add(text);
      return;
    }
    places.push({
      path,
      literals: text.split(MARKS).filter((_, i) => i % 2 === 0),
      harmless: [
        spelled(text, marked.secrets, (secret) => secret.placeholder),
        spelled(text, marked.secrets, (secret) => secret.text),
      ],
      expected: valueAt(expected, path),
    });
  });
  return { places, texts };
}

export interface Placing {
  readonly secrets: readonly MarkedSecret[];
  readonly secretTexts: readonly string[] | undefined;
  /** Whether every value was seen to end where its text does. */
  readonly isProven: boolean;
  isMemberGone: boolean;
}

/** Returns `held` itself where it holds nothing to hide. */
export function placed(marked: unknown, held: unknown, placing: Placing): Placed {
  if (!isMarked(marked) || isMaskLeaf(held)) return { value: held, sure: true };
  if (typeof marked === 'string') {
    return placedLeaf(marked, held, placing.secrets, placing.secretTexts);
  }
  if (Array.isArray(marked)) {
    if (!Array.isArray(held) || held.length !== marked.length) return MASKED;
    const items = marked.map((item, i) => placed(item, held[i], placing));
    const sure = items.every((item) => item.sure);
    if (!sure && !pairs(marked, held)) return MASKED;
    const isSame = items.every(({ value }, i) => value === held[i]);
    return { value: isSame ? held : items.map(({ value }) => value), sure };
  }
  if (!isPlainObject(held) || !hasPlainPrototype(held)) return MASKED;
  const places = marked as Bag;
  if (
    !placing.isProven &&
    Object.entries(held).some(
      ([key, child]) => !Object.hasOwn(places, key) && !isAddedList(key, child)
    )
  ) {
    return MASKED;
  }
  let out = held;
  let sure = true;
  for (const [key, child] of Object.entries(places)) {
    if (key.includes(MARK)) return MASKED;
    if (!isMarked(child)) continue;
    if (!Object.hasOwn(held, key)) {
      placing.isMemberGone = true;
      sure = false;
      continue;
    }
    const below = placed(child, held[key], placing);
    if (below.value !== held[key]) {
      if (out === held) out = Object.assign(Object.create(null) as Bag, held);
      out[key] = below.value;
    }
    sure &&= below.sure;
  }
  return { value: out, sure };
}
