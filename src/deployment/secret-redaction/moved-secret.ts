import { identityKeyFor } from './identity-keys.js';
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

/** Values that many settings share, so while one stands at its place an equal one is no copy. */
const COMMON_VALUE = /^(?:true|false|\d{1,3})$/i;

export interface MovedSecretRecord {
  /** What drift compares: the snapshot, or without one the template's properties. */
  readonly baseline: Bag;
  /** `baseline` with its references resolved, where that is known. */
  readonly resolved?: Bag;
  readonly properties: Bag;
  /** Paths a read never returns, `*` for each item of a list: their absence tells nothing. */
  readonly neverRead?: ReadonlyArray<readonly string[]> | undefined;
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
  /** Whether a secret of the property `key` is missing from its place. */
  isLost(key: string): boolean;
  /** Whether AWS returned `text` at `path` in a list, as a secret or what may be one. */
  isFoundInList(path: Path, text: string): boolean;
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

function isNeverRead(path: Path, neverRead: ReadonlyArray<readonly string[]>): boolean {
  return neverRead.some((own) => {
    let at = 0;
    for (const segment of own) {
      // Some lists of paths leave the `*` of a list out.
      while (segment !== '*' && typeof path[at] === 'number') at++;
      if (at >= path.length) return false;
      if (segment === '*' ? typeof path[at] !== 'number' : segment !== path[at]) return false;
      at++;
    }
    return own.length > 0;
  });
}

function withoutNeverRead(
  value: unknown,
  path: Path,
  neverRead: ReadonlyArray<readonly string[]>
): unknown {
  if (neverRead.length === 0) return value;
  if (Array.isArray(value)) {
    return value.map((item, i) => withoutNeverRead(item, [...path, i], neverRead));
  }
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !isNeverRead([...path, key], neverRead))
      .map(([key, child]) => [key, withoutNeverRead(child, [...path, key], neverRead)])
  );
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

/** Whether the template may declare `item` as `own`: AWS may add members to it. */
function mayDeclare(own: unknown, item: unknown, isSecretText: (text: string) => boolean): boolean {
  if (isMaskLeaf(item)) return true;
  if (Array.isArray(own)) {
    return (
      Array.isArray(item) &&
      item.length === own.length &&
      own.every((child, i) => mayDeclare(child, item[i], isSecretText))
    );
  }
  if (isPlainObject(own)) {
    return (
      isPlainObject(item) &&
      Object.entries(own).every(
        ([key, child]) => Object.hasOwn(item, key) && mayDeclare(child, item[key], isSecretText)
      )
    );
  }
  return own === item && !(typeof own === 'string' && isSecretText(own));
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
    if (publicTokens?.has(text) === true || COMMON_VALUE.test(text)) return true;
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
  const resolvedAt = (key: string, path: Path): string | undefined => {
    const value = valueAt(resolved[key], path);
    return typeof value === 'string' && value !== '' && !isSecretText(value) ? value : undefined;
  };
  /** By property, the known values that are missing from their places. */
  const gone = new Map<string, string[]>();
  const miss = (key: string, path: Path, leaf: unknown): void => {
    const value = mentionsMask(String(leaf)) ? undefined : resolvedAt(key, path);
    if (value === undefined) lost.add(key);
    else gone.set(key, [...(gone.get(key) ?? []), value]);
  };
  /** The places below a list where AWS returned a secret, or what may be one. */
  const foundInLists = new Set<string>();
  const isInList = (path: Path): boolean => path.some((segment) => typeof segment === 'number');
  /** Another pass masks the value of a reference, and tells whether it could place it. */
  const noteFound = (key: string, leaf: unknown, livePath: Path): void => {
    if (isMaskLeaf(leaf)) foundInLists.add(JSON.stringify([key, ...livePath]));
  };
  const learnAt = (key: string, leaf: unknown, now: unknown, path: Path, livePath: Path): void => {
    recorded.add(String(leaf));
    const value = resolvedAt(key, path);
    if (value !== undefined && publicTokens?.has(value) !== true && !COMMON_VALUE.test(value)) {
      (mentionsMask(String(leaf)) ? needles : known).add(value);
    }
    if (!isInList(path)) places.add(JSON.stringify([key, ...path]));
    if (!learn(key, now, leaf)) miss(key, path, leaf);
    else if (isInList(path)) noteFound(key, leaf, livePath);
  };
  /** Finds each secret of `held` in `now`, the value AWS returned for the same place. */
  const locate = (
    key: string,
    [held, now, declared]: readonly [unknown, unknown, unknown],
    path: Path,
    livePath: Path
  ): void => {
    if (secretLeavesOf(held).length === 0) return;
    if (isPlainObject(held)) {
      for (const [own, child] of Object.entries(held)) {
        locate(
          key,
          [child, childAt(now, own), childAt(declared, own)],
          [...path, own],
          [...livePath, own]
        );
      }
    } else if (Array.isArray(held)) {
      const live: readonly unknown[] = Array.isArray(now) ? now : [];
      for (const { index, at, others, own } of pairedItems(key, held, live, declared)) {
        const item = at === undefined ? undefined : live[at];
        locate(key, [held[index], item, own], [...path, index], [...livePath, at ?? -1]);
        for (const { place, leaf } of others) {
          learn(key, valueAt(live, place), leaf);
          noteFound(key, leaf, [...livePath, ...place]);
        }
      }
    } else if (!isDeclaredText(declared, now)) learnAt(key, held, now, path, livePath);
  };
  /** Whether a snapshot masks a text here that the template declares in clear. */
  const isDeclaredText = (declared: unknown, now: unknown): boolean =>
    typeof declared === 'string' && !isSecretText(declared) && declared === now;
  /**
   * Each item of `held` with a secret: where AWS returned it, and what the template declares for it.
   * `others` are the leaves of more items that may be it, in a list that names none.
   */
  const pairedItems = (
    key: string,
    held: readonly unknown[],
    live: readonly unknown[],
    declared: unknown
  ): {
    index: number;
    at: number | undefined;
    others: { place: Path; leaf: unknown }[];
    own: unknown;
  }[] => {
    const template: readonly unknown[] = Array.isArray(declared) ? declared : [];
    const items = held.map((item, index) => {
      const leaves = secretLeavesOf(item);
      const hidden = leaves.map((leaf) => ({ coordinate: ['item', ...leaf], value: SECRET_MASK }));
      return { index, leaves, item: replaceAtCoordinates({ item }, hidden)['item'] };
    });
    // Without names a snapshot masks each item that may be the secret one: the template tells them.
    const ownOf = new Map<number, unknown>();
    const assigned = new Set<number>();
    const assign = (i: number, own: unknown, isAtIndex: boolean): void => {
      const isIt = ({ index, item }: (typeof items)[number]): boolean =>
        !ownOf.has(index) && mayDeclare(own, item, isSecretText);
      const it = items.find((item) => item.index === i && isIt(item));
      const found = it ?? (isAtIndex ? undefined : items.find(isIt));
      if (found === undefined) return;
      ownOf.set(found.index, own);
      assigned.add(i);
    };
    const rest = [...template.entries()];
    const isReturned = (own: unknown): boolean =>
      secretLeavesOf(own).length === 0 && live.some((other) => mayBeItem(own, other));
    for (const [i, own] of rest) if (isReturned(own)) assign(i, own, false);
    const others = rest.filter(([, own]) => !isReturned(own));
    for (const [i, own] of others) assign(i, own, true);
    for (const [i, own] of others) if (!assigned.has(i)) assign(i, own, false);
    const isPublic = ({ index, leaves }: (typeof items)[number]): boolean =>
      leaves.length === 0 || (ownOf.has(index) && secretLeavesOf(ownOf.get(index)).length === 0);
    const open = new Set(live.keys());
    const pairs = new Map<number, number>();
    const pair = (index: number, at: number | undefined): void => {
      if (at !== undefined && open.delete(at)) pairs.set(index, at);
    };
    const find = (isIt: (own: unknown) => boolean): number | undefined =>
      [...open].find((at) => isIt(live[at]));
    const id = identityKeyFor(live, held);
    if (id !== undefined) {
      for (const { index, item } of items) {
        const name = childAt(item, id);
        pair(
          index,
          find((own) => childAt(own, id) === name)
        );
      }
    }
    for (const own of items.filter(isPublic)) {
      if (pairs.has(own.index)) continue;
      const item = own.leaves.length === 0 ? own.item : ownOf.get(own.index);
      pair(
        own.index,
        find((other) => mayBeItem(item, other))
      );
    }
    const mayHold = (own: unknown, leaves: readonly Path[]): boolean =>
      leaves.every((leaf) => {
        const nested = leaf.findIndex((segment) => typeof segment === 'number');
        const at = valueAt(own, nested < 0 ? leaf : leaf.slice(0, nested));
        if (nested >= 0) return Array.isArray(at);
        return at !== undefined && at !== null && !textsOf(key).has(String(at as string));
      });
    const secretItems = items.filter((own) => !isPublic(own));
    const candidates = new Map<number, number[]>();
    for (const isWhole of [true, false]) {
      for (const { index, item, leaves } of secretItems) {
        if (pairs.has(index)) continue;
        const isIt = (at: number): boolean =>
          mayHold(live[at], leaves) && (!isWhole || mayBeItem(item, live[at]));
        const all = [...open].filter(isIt);
        candidates.set(index, all);
        pair(index, all.includes(index) ? index : all[0]);
      }
    }
    return secretItems.map(({ index, leaves }) => {
      const at = pairs.get(index);
      const others = (candidates.get(index) ?? [])
        .filter((other) => open.has(other))
        .flatMap((other) =>
          leaves.map((leaf) => ({ place: [other, ...leaf], leaf: valueAt(held[index], leaf) }))
        );
      return { index, at, others, own: ownOf.get(index) };
    });
  };
  for (const [key, stored] of Object.entries(baseline)) {
    if (live[key] === undefined || live[key] === null || isNeverRead([key], neverRead)) continue;
    const held = withoutNeverRead(stored, [key], neverRead);
    locate(key, [held, live[key], properties[key]], [], []);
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
      gone.get(key)?.some((value) => own.includes(value)) === true ||
      needles.has(own) ||
      (!isOwn && known.has(own)) ||
      parts.some((part) => own.includes(part)) ||
      (isName && knownParts.some((part) => own.includes(part))));
  return {
    name: (key, own) => isStray(key, own, true),
    isPlace,
    // The bag of a caller can have the order of the snapshot, so the place alone is no proof.
    isFoundInList: (path, text) =>
      placed?.has(String(path[0])) !== true &&
      foundInLists.has(JSON.stringify(path)) &&
      String(valueAt(live, path) as string) === text,
    isLost: (key) => lost.has(key) && placed?.has(key) !== true,
    value: (path, value) => {
      const key = String(path[0]);
      const isOwn = isPlace(path);
      let isFound = false;
      eachText(value, (own, _path, isName) => (isFound ||= isStray(key, own, isName, isOwn)));
      return isFound;
    },
  };
}

/** Where `bag` shows a secret below a list, whose items AWS may return in any order. */
export function listedSecretsIn(bag: Bag, test: MovedSecretTest): (string | number)[][] {
  const found: (string | number)[][] = [];
  eachText(bag, (text, path, isName) => {
    if (!isName && !isMaskLeaf(text) && test.isFoundInList(path, text)) found.push([...path]);
  });
  return found;
}

/** The top-level properties of `bag` that show what may be such a secret. */
export function propertiesWithMovedSecrets(bag: Bag, test: MovedSecretTest): string[] {
  const isShown = (key: string, value: unknown, path: Path): boolean => {
    if (Array.isArray(value)) return value.some((item, i) => isShown(key, item, [...path, i]));
    if (!isPlainObject(value)) return !test.isPlace(path) && test.value(path, value);
    return Object.entries(value).some(
      ([own, child]) => test.name(key, own) || isShown(key, child, [...path, own])
    );
  };
  return Object.entries(bag)
    .filter(([key, value]) => isShown(key, value, [key]))
    .map(([key]) => key);
}

/** The property as the record had it, so that drift goes on comparing it with AWS. */
export function recordedProperty(
  key: string,
  { baseline, neverRead = [] }: Pick<MovedSecretRecord, 'baseline' | 'neverRead'>
): unknown {
  return Object.hasOwn(baseline, key)
    ? withoutNeverRead(structuredClone(baseline[key]), [key], neverRead)
    : undefined;
}

export function keptPropertiesNote(keys: readonly string[]): string {
  return (
    `${keys.join(', ')} left as recorded — AWS shows a text there that may be the value of a ` +
    `secret under another key, so it was not saved. 'cdkd drift' goes on reporting the difference.`
  );
}
