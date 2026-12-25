import { equalModuloMask } from '../../analyzer/drift-calculator.js';
import { SECRET_MASK } from './pairs.js';
import { isMaskLeaf, mentionsMask } from './recorded-secrecy.js';
import { dynamicReferenceSpans } from './redact-path/reference-tokens.js';
import { isPlainObject } from './rules.js';

/**
 * A secret that state holds only as the mask can be found in AWS by its place alone. Once that
 * place is empty, any new text of the property may be the secret under another key.
 */

type Bag = Record<string, unknown>;
type Path = readonly (string | number)[];

/** Fewer characters stand in any text, so they tell a secret only as the whole of one. */
const MIN_PART_LENGTH = 4;

export interface MovedSecretRecord {
  /** What drift compares: the snapshot, or without one the template's properties. */
  readonly baseline: Bag;
  /** `baseline` with its references resolved, where that is known. */
  readonly resolved?: Bag;
  readonly properties: Bag;
  /** Paths AWS never returns, so their absence tells nothing. */
  readonly neverRead?: ReadonlyArray<readonly string[]>;
}

export interface MovedSecretTest {
  /** Whether `value`, read back in the property `key`, shows a text that may be a secret. */
  value(key: string, value: unknown): boolean;
  /** The same of one text or key name. */
  text(key: string, text: string): boolean;
}

function childAt(value: unknown, segment: string | number): unknown {
  if (Array.isArray(value)) return typeof segment === 'number' ? value[segment] : undefined;
  return isPlainObject(value) && Object.hasOwn(value, segment) ? value[segment] : undefined;
}

const valueAt = (value: unknown, path: Path): unknown => path.reduce(childAt, value);

/** Calls `visit` with each text, number and boolean, and each key as a text of its own. */
function eachText(
  value: unknown,
  visit: (text: string, path: Path, isKey: boolean) => void,
  path: Path = []
): void {
  if (value === null || value === undefined || value === '') return;
  if (Array.isArray(value)) {
    value.forEach((item, i) => eachText(item, visit, [...path, i]));
  } else if (typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      visit(key, [...path, key], true);
      eachText(child, visit, [...path, key]);
    }
  } else visit(String(value as string | number | boolean), path, false);
}

export function movedSecretTest(
  record: MovedSecretRecord,
  live: Bag,
  isSecretReference: (token: string) => boolean
): MovedSecretTest {
  const { baseline, resolved = baseline, properties, neverRead = [] } = record;
  const holdsReference = (text: string): boolean =>
    dynamicReferenceSpans(text).some(({ start, end }) => isSecretReference(text.slice(start, end)));
  const publicTexts = new Map<string, ReadonlySet<string>>();
  const textsOf = (key: string): ReadonlySet<string> => {
    let texts = publicTexts.get(key);
    if (texts === undefined) {
      const own = new Set<string>([key]);
      for (const bag of [baseline[key], properties[key]]) {
        eachText(bag, (text) => {
          if (!mentionsMask(text) && !holdsReference(text)) own.add(text);
        });
      }
      publicTexts.set(key, (texts = own));
    }
    return texts;
  };
  const needles = new Set<string>();
  /** The properties in which some secret does not stand at its place any more. */
  const lost = new Set<string>();
  /** Whether what stands at the place of a masked leaf may be its secret. */
  const learn = (key: string, held: unknown): boolean => {
    if (held === null || held === undefined || typeof held === 'object') return false;
    const text = String(held as string | number | boolean);
    if (isMaskLeaf(text)) return true;
    if (text === '' || textsOf(key).has(text)) return false;
    needles.add(text);
    return true;
  };
  for (const [key, held] of Object.entries(baseline)) {
    if (live[key] === undefined || live[key] === null) continue;
    const lists = new Set<string>();
    eachText(held, (text, path, isKey) => {
      if (isKey) return;
      if (!mentionsMask(text)) {
        if (!holdsReference(text)) return;
        const known = valueAt(resolved[key], path);
        if (typeof known === 'string' && !holdsReference(known)) {
          if (known !== '') needles.add(known);
          return;
        }
      }
      const listed = path.findIndex((segment) => typeof segment === 'number');
      if (listed < 0) {
        if (learn(key, valueAt(live[key], path))) return;
        if (!neverRead.some((own) => [key, ...path].join('\0') === own.join('\0'))) lost.add(key);
        return;
      }
      // The items of a list may come back in another order.
      const listPath = path.slice(0, listed);
      const id = JSON.stringify(listPath);
      if (lists.has(id)) return;
      lists.add(id);
      const recorded = valueAt(held, listPath) as unknown[];
      const now = valueAt(live[key], listPath);
      const open = Array.isArray(now) ? [...(now as unknown[])] : [];
      const take = (item: unknown): unknown => {
        const at = open.findIndex((own) => equalModuloMask(item, own, SECRET_MASK));
        return at < 0 ? undefined : open.splice(at, 1)[0];
      };
      const holdsSecret = (item: unknown): boolean => {
        let isFound = false;
        eachText(item, (own) => (isFound ||= mentionsMask(own) || holdsReference(own)));
        return isFound;
      };
      for (const item of recorded.filter((own) => !holdsSecret(own))) take(item);
      for (const item of recorded.filter(holdsSecret)) {
        const found = take(item);
        let isHeld = found !== undefined;
        eachText(item, (own, below, isOwnKey) => {
          if (!isOwnKey && mentionsMask(own)) isHeld &&= learn(key, valueAt(found, below));
        });
        if (!isHeld) lost.add(key);
      }
    });
  }
  const parts = [...needles].filter((needle) => needle.length >= MIN_PART_LENGTH);
  const text = (key: string, own: string): boolean =>
    !textsOf(key).has(own) &&
    !isMaskLeaf(own) &&
    (lost.has(key) ||
      needles.has(own) ||
      parts.some(
        (needle) => own.includes(needle) || (own.length >= MIN_PART_LENGTH && needle.includes(own))
      ));
  return {
    text,
    value: (key, value) => {
      let isFound = false;
      eachText(value, (own) => (isFound ||= text(key, own)));
      return isFound;
    },
  };
}

/** The leaves of `bag` that may show such a secret; the object around it where a key may. */
export function movedSecretPaths(bag: Bag, test: MovedSecretTest): (string | number)[][] {
  const pathsIn = (key: string, value: unknown, path: Path): (string | number)[][] => {
    if (Array.isArray(value)) {
      return value.flatMap((item, i) => pathsIn(key, item, [...path, i]));
    }
    if (!isPlainObject(value)) return test.value(key, value) ? [[...path]] : [];
    if (Object.keys(value).some((own) => test.text(key, own))) return [[...path]];
    return Object.entries(value).flatMap(([own, child]) => pathsIn(key, child, [...path, own]));
  };
  return Object.entries(bag).flatMap(([key, value]) => pathsIn(key, value, [key]));
}
