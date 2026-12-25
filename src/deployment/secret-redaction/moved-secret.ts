import { isDeepStrictEqual } from 'node:util';
import { replaceAtCoordinates } from './noecho-leaves.js';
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
  /** Texts that are public even where a secret has the same value, such as the Region. */
  readonly publicTokens?: ReadonlySet<string> | undefined;
  /** Properties whose secrets another pass finds by their place. */
  readonly placed?: ReadonlySet<string>;
}

export interface MovedSecretTest {
  /** Whether `value`, read back at `path`, shows a text that may be a secret of another place. */
  value(path: Path, value: unknown): boolean;
  /** The same of one key name. */
  name(key: string, name: string): boolean;
  /** Whether a secret of the record belongs at `path`, where the other passes find it. */
  isPlace(path: Path): boolean;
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

/** Whether `own` may be `item`, in which the mask stands for any value. */
function mayBeItem(item: unknown, own: unknown): boolean {
  if (isMaskLeaf(item)) return own !== null && own !== undefined;
  if (Array.isArray(item)) {
    return (
      Array.isArray(own) &&
      own.length === item.length &&
      item.every((child, i) => mayBeItem(child, own[i]))
    );
  }
  if (!isPlainObject(item)) return item === own;
  const keys = Object.keys(item);
  return (
    isPlainObject(own) &&
    Object.keys(own).length === keys.length &&
    keys.every((key) => Object.hasOwn(own, key) && mayBeItem(item[key], own[key]))
  );
}

export function movedSecretTest(
  record: MovedSecretRecord,
  live: Bag,
  isSecretReference: (token: string) => boolean
): MovedSecretTest {
  const {
    baseline,
    resolved = baseline,
    properties,
    neverRead = [],
    publicTokens,
    placed,
  } = record;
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
  /**
   * What stands at a place the record spells as a reference. Another pass finds the value of one
   * inside a longer text, but not a short one, and none in a key name.
   */
  const known = new Set<string>();
  const places = new Set<string>();
  /** The texts of secret leaves as state spells them. */
  const recorded = new Set<string>();
  /** The properties in which some secret does not stand at its place any more. */
  const lost = new Set<string>();
  /** Whether what stands at the place of a masked leaf may be its secret. */
  const learn = (key: string, held: unknown, leaf: unknown): boolean => {
    if (held === null || held === undefined) return false;
    const isKnown = typeof leaf === 'string' && !mentionsMask(leaf);
    if (typeof held === 'object') return isKnown;
    const text = String(held as string | number | boolean);
    if (text === '' || textsOf(key).has(text)) return false;
    if (publicTokens?.has(text) === true) return true;
    (isKnown ? known : needles).add(text);
    return true;
  };
  const isSecretText = (text: string): boolean => mentionsMask(text) || holdsReference(text);
  const secretLeavesOf = (value: unknown): (string | number)[][] => {
    const leaves: (string | number)[][] = [];
    eachText(value, (text, path, isKey) => {
      if (!isKey && isSecretText(text)) leaves.push([...path]);
    });
    return leaves;
  };
  for (const [key, held] of Object.entries(baseline)) {
    if (live[key] === undefined || live[key] === null) continue;
    const lists = new Set<string>();
    for (const path of secretLeavesOf(held)) {
      const leaf = valueAt(held, path);
      recorded.add(String(leaf));
      const value = valueAt(resolved[key], path);
      if (
        typeof value === 'string' &&
        value !== '' &&
        !isSecretText(value) &&
        publicTokens?.has(value) !== true
      ) {
        (mentionsMask(String(leaf)) ? needles : known).add(value);
      }
      const listed = path.findIndex((segment) => typeof segment === 'number');
      if (listed < 0) {
        const isUnread = neverRead.some((own) => [key, ...path].join('\0') === own.join('\0'));
        places.add(JSON.stringify([key, ...path]));
        if (!learn(key, valueAt(live[key], path), leaf) && !isUnread) lost.add(key);
        continue;
      }
      const listPath = path.slice(0, listed);
      const id = JSON.stringify(listPath);
      if (lists.has(id)) continue;
      lists.add(id);
      const now = valueAt(live[key], listPath);
      const items = (valueAt(held, listPath) as unknown[]).map((item) => ({
        stored: item,
        item: replaceAtCoordinates(
          { item },
          secretLeavesOf(item).map((leaf) => ({
            coordinate: ['item', ...leaf],
            value: SECRET_MASK,
          }))
        )['item'],
        leaves: secretLeavesOf(item),
      }));
      // The items may come back in another order, and beside the secret an item may be edited.
      const open = Array.isArray(now) ? [...(now as unknown[])] : [];
      const take = (isIt: (own: unknown) => boolean): { own: unknown } | undefined => {
        const at = open.findIndex(isIt);
        return at < 0 ? undefined : { own: open.splice(at, 1)[0] };
      };
      const same = (item: unknown) => take((own) => mayBeItem(item, own));
      for (const { item, leaves } of items) if (leaves.length === 0) same(item);
      const secretItems = items.filter(({ leaves }) => leaves.length > 0);
      // A list without names is masked at each item that may be the secret one.
      const declared = valueAt(properties[key], listPath);
      for (const own of Array.isArray(declared) ? (declared as unknown[]) : []) {
        if (
          secretLeavesOf(own).length > 0 ||
          items.some(({ item }) => isDeepStrictEqual(own, item))
        ) {
          continue;
        }
        const at = secretItems.findIndex(({ item }) => mayBeItem(item, own));
        if (at >= 0 && same(own) !== undefined) secretItems.splice(at, 1);
      }
      const found = secretItems.map(({ item }) => same(item));
      for (const [i, { leaves, stored }] of secretItems.entries()) {
        const pair =
          found[i] ?? take((own) => leaves.every((leaf) => valueAt(own, leaf) !== undefined));
        if (!leaves.every((at) => learn(key, valueAt(pair?.own, at), valueAt(stored, at)))) {
          lost.add(key);
        }
      }
    }
  }
  const partsOf = (texts: ReadonlySet<string>): string[] =>
    [...texts].filter((own) => own.length >= MIN_PART_LENGTH);
  const isPlace = (path: Path): boolean => places.has(JSON.stringify(path));
  const [parts, knownParts] = [partsOf(needles), partsOf(known)];
  const isStray = (key: string, own: string, isName: boolean, isOwn = false): boolean =>
    placed?.has(key) !== true &&
    !isMaskLeaf(own) &&
    !recorded.has(own) &&
    !textsOf(key).has(own) &&
    (lost.has(key) ||
      needles.has(own) ||
      (!isOwn && known.has(own)) ||
      parts.some((part) => own.includes(part)) ||
      (isName && knownParts.some((part) => own.includes(part))));
  return {
    name: (key, own) => isStray(key, own, true),
    isPlace,
    value: (path, value) => {
      const key = String(path[0]);
      const isOwn = isPlace(path);
      let isFound = false;
      eachText(value, (own, _path, isName) => (isFound ||= isStray(key, own, isName, isOwn)));
      return isFound;
    },
  };
}

/** Masks what may be such a secret: a text, or the object around a key name that shows one. */
export function withMovedSecretsMasked(
  bag: Bag,
  test: MovedSecretTest,
  onHidden: (path: (string | number)[]) => void
): Bag {
  let isChanged = false;
  const masked = (key: string, value: unknown, path: (string | number)[]): unknown => {
    if (Array.isArray(value)) return value.map((item, i) => masked(key, item, [...path, i]));
    const isHidden = isPlainObject(value)
      ? Object.keys(value).some((own) => test.name(key, own))
      : !test.isPlace(path) && test.value(path, value);
    if (isHidden) {
      isChanged = true;
      onHidden(path);
      return SECRET_MASK;
    }
    if (!isPlainObject(value)) return value;
    return Object.fromEntries(
      Object.entries(value).map(([own, child]) => [own, masked(key, child, [...path, own])])
    );
  };
  const out = Object.fromEntries(
    Object.entries(bag).map(([key, value]) => [key, masked(key, value, [key])])
  );
  return isChanged ? out : bag;
}
