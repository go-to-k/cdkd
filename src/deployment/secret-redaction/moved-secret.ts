import { identityKeyFor } from './identity-keys.js';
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
  /** The properties with a list that `bag` changes and in which several items may be the secret one. */
  guessedKeys(bag: Bag): string[];
  /**
   * The public texts that `bag` masks below a list: the template declares them there in clear, or
   * each secret stands elsewhere and nothing in `proven` names their place.
   */
  publicTextsMaskedIn(
    bag: Bag,
    proven: readonly Path[]
  ): { coordinate: (string | number)[]; value: unknown }[];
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

/** The texts at `path`, in every item of a list on the way. */
function textsAt(value: unknown, [first, ...rest]: Path): string[] {
  if (value === null || value === undefined || value === '') return [];
  if (first === undefined) return typeof value === 'object' ? [] : [String(value as string)];
  if (typeof first !== 'number') return textsAt(childAt(value, first), rest);
  return Array.isArray(value) ? value.flatMap((item) => textsAt(item, rest)) : [];
}

/**
 * Pairs the items of two lists: by name, else the highest score first and then the same index.
 * `scoreOf` gives no score for two items that cannot be the same.
 */
function pairsOf(
  left: readonly unknown[],
  right: readonly unknown[],
  scoreOf: (index: number) => ((at: number) => number | undefined) | undefined
): Map<number, number> {
  const pairs = new Map<number, number>();
  const open = new Set(right.keys());
  const id = identityKeyFor(right, left, ['Id']);
  if (id !== undefined) {
    const places = new Map(right.map((item, at) => [childAt(item, id), at]));
    for (const [index, item] of left.entries()) {
      const at = places.get(childAt(item, id));
      if (at !== undefined && open.delete(at)) pairs.set(index, at);
    }
  }
  const options: { index: number; at: number; score: number }[] = [];
  for (const index of left.keys()) {
    const score = pairs.has(index) ? undefined : scoreOf(index);
    if (score === undefined) continue;
    for (const at of open) {
      const own = score(at);
      if (own !== undefined) options.push({ index, at, score: own });
    }
  }
  const isMoved = ({ index, at }: (typeof options)[number]): number => (index === at ? 0 : 1);
  options.sort((a, b) => b.score - a.score || isMoved(a) - isMoved(b));
  for (const { index, at } of options) {
    if (!pairs.has(index) && open.delete(at)) pairs.set(index, at);
  }
  return pairs;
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
  /** By place below a list where AWS returned what may be a secret: whether it is the only one. */
  const foundInLists = new Map<string, boolean>();
  const foundCount = new Map<string, number>();
  const isInList = (path: Path): boolean => path.some((segment) => typeof segment === 'number');
  const learnAt = (
    key: string,
    leaf: unknown,
    now: unknown,
    path: Path,
    livePath: Path,
    isOnly: boolean | undefined
  ): void => {
    recorded.add(String(leaf));
    const value = resolvedAt(key, path);
    if (value !== undefined && publicTokens?.has(value) !== true && !COMMON_VALUE.test(value)) {
      (mentionsMask(String(leaf)) ? needles : known).add(value);
    }
    if (!isInList(path)) places.add(JSON.stringify([key, ...path]));
    if (!learn(key, now, leaf)) return miss(key, path, leaf);
    foundCount.set(key, (foundCount.get(key) ?? 0) + 1);
    if (isInList(path) && isMaskLeaf(leaf) && isOnly !== undefined) {
      foundInLists.set(JSON.stringify([key, ...livePath]), isOnly);
    }
  };
  const hasSecret = (value: unknown): boolean => secretLeavesOf(value).length > 0;
  /** What the template declares below `declared`, where a secret text covers all of its place. */
  const declaredBelow = (declared: unknown, segment: string | number): unknown =>
    typeof declared === 'string' && isSecretText(declared) ? declared : childAt(declared, segment);
  /**
   * Finds each secret of `held` in `now`, the value AWS returned for the same place. Only the
   * template tells a secret: a snapshot can mask public texts too.
   */
  const locate = (
    key: string,
    [held, now, declared]: readonly [unknown, unknown, unknown],
    path: Path,
    livePath: Path,
    isSure = true
  ): void => {
    if (!hasSecret(held) || !hasSecret(declared)) return;
    if (isPlainObject(held)) {
      for (const [own, child] of Object.entries(held)) {
        locate(
          key,
          [child, childAt(now, own), declaredBelow(declared, own)],
          [...path, own],
          [...livePath, own],
          isSure
        );
      }
    } else if (Array.isArray(held)) {
      const live: readonly unknown[] = Array.isArray(now) ? now : [];
      for (const { index, at, others, own } of pairedItems(key, held, live, declared)) {
        const item = at === undefined ? undefined : live[at];
        const isOnly = isSure && others.length === 0;
        locate(key, [held[index], item, own], [...path, index], [...livePath, at ?? -1], isOnly);
        for (const other of others) {
          locate(
            key,
            [held[index], live[other], own],
            [...path, index],
            [...livePath, other],
            false
          );
        }
      }
    } else {
      // Another pass masks the value of a reference, and tells whether it could place it.
      const isKnown = typeof declared === 'string' && holdsReference(declared);
      learnAt(key, held, now, path, livePath, isKnown ? undefined : isSure);
    }
  };
  /**
   * Each item of `held` that the template declares with a secret: where AWS returned it, and what
   * the template declares for it. `others` are more items that may be it, where no name tells.
   */
  const pairedItems = (
    key: string,
    held: readonly unknown[],
    live: readonly unknown[],
    declared: unknown
  ): { index: number; at: number | undefined; others: number[]; own: unknown }[] => {
    const template: readonly unknown[] = Array.isArray(declared) ? declared : [];
    const clearLeavesOf = (value: unknown): { path: Path; text: string }[] => {
      const leaves: { path: Path; text: string }[] = [];
      eachText(value, (text, path, isKey) => {
        if (!isKey && !isSecretText(text)) leaves.push({ path, text });
      });
      return leaves;
    };
    const countEqual = (leaves: ReturnType<typeof clearLeavesOf>, item: unknown): number =>
      leaves.filter(({ path, text }) => {
        const own = valueAt(item, path);
        return own !== undefined && own !== null && String(own as string) === text;
      }).length;
    const templateLeaves = template.map(clearLeavesOf);
    const owners = pairsOf(template, held, (i) => {
      const places = secretLeavesOf(template[i]);
      return (index) =>
        places.every((place) => {
          const texts = textsAt(held[index], place);
          return texts.length === 0 || texts.some(isSecretText);
        })
          ? countEqual(templateLeaves[i]!, held[index])
          : undefined;
    });
    const ownOf = new Map([...owners].map(([i, index]) => [index, i]));
    const secretItems = new Map<
      number,
      { own: unknown; score: (at: number) => number | undefined }
    >();
    for (const [index, item] of held.entries()) {
      const i = ownOf.get(index);
      const own = i === undefined ? declaredBelow(declared, -1) : template[i];
      const leaves = secretLeavesOf(item).filter((leaf) => isSecretPlace(own, leaf));
      if (leaves.length === 0) continue;
      const clear = [...clearLeavesOf(item), ...(i === undefined ? [] : templateLeaves[i]!)];
      const isIt = (other: unknown): boolean =>
        leaves.every((leaf) => textsAt(other, leaf).some((text) => !textsOf(key).has(text)));
      secretItems.set(index, {
        own,
        score: (at) => (isIt(live[at]) ? countEqual(clear, live[at]) : undefined),
      });
    }
    const pairs = pairsOf(held, live, (index) => secretItems.get(index)?.score);
    const taken = new Set(pairs.values());
    const id = identityKeyFor(live, held, ['Id']);
    return [...secretItems].map(([index, { own, score }]) => {
      const at = pairs.get(index);
      const best = at === undefined ? undefined : score(at);
      const isNamed =
        id !== undefined && at !== undefined && childAt(held[index], id) === childAt(live[at], id);
      const others = [...live.keys()].filter(
        (other) =>
          !isNamed && best !== undefined && !taken.has(other) && (score(other) ?? -1) >= best
      );
      return { index, at, others, own };
    });
  };
  /** Whether the template declares a secret at `path`, in any item of a list on the way. */
  const isSecretPlace = (declared: unknown, path: Path): boolean => {
    if (typeof declared === 'string') return isSecretText(declared);
    const [first, ...rest] = path;
    if (first === undefined) return hasSecret(declared);
    if (Array.isArray(declared)) return declared.some((item) => isSecretPlace(item, rest));
    return isSecretPlace(childAt(declared, first), rest);
  };
  for (const [key, stored] of Object.entries(baseline)) {
    if (live[key] === undefined || live[key] === null || isNeverRead([key], neverRead)) continue;
    const held = withoutNeverRead(stored, [key], neverRead);
    locate(key, [held, live[key], properties[key]], [], []);
  }
  /** Whether AWS returned each secret of the property at a place that no other item can claim. */
  const isSettled = (key: string): boolean =>
    !lost.has(key) &&
    !gone.has(key) &&
    !guessedKeys().includes(key) &&
    foundCount.get(key) === secretLeavesOf(properties[key]).length;
  const guessedKeys = (bag?: Bag): string[] => {
    const listAt = (own: Bag, path: Path): string | undefined =>
      JSON.stringify(
        valueAt(
          own,
          path.slice(
            0,
            path.findIndex((at) => typeof at === 'number')
          )
        )
      );
    const keys = [...foundInLists]
      .filter(([, isOnly]) => !isOnly)
      .map(([place]) => JSON.parse(place) as Path)
      .filter((path) => bag === undefined || listAt(bag, path) !== listAt(baseline, path))
      .map(([key]) => String(key));
    return [...new Set(keys)].filter((key) => placed?.has(key) !== true);
  };
  const publicTextsMaskedIn = (
    bag: Bag,
    proven: readonly Path[]
  ): { coordinate: (string | number)[]; value: unknown }[] => {
    const isProven = new Set(proven.map((path) => JSON.stringify(path)));
    const found: { coordinate: (string | number)[]; value: unknown }[] = [];
    eachText(bag, (text, path, isName) => {
      const key = String(path[0]);
      if (isName || !isMaskLeaf(text) || !isInList(path) || placed?.has(key) === true) return;
      const value = valueAt(live, path);
      if (value === undefined || value === null || typeof value === 'object') return;
      const own = String(value as string);
      if (isSecretText(own) || !isMaskedCopy(bag[key], live[key])) return;
      const isIt = (other: string): boolean => other === own;
      const declared = textsAt(properties, path).filter(isIt).length;
      const place = JSON.stringify(path);
      // One more than the template declares may be a secret with the same value.
      const isDeclared = declared > 0 && textsAt(live, path).filter(isIt).length <= declared;
      const isOther =
        isSettled(key) &&
        !foundInLists.has(place) &&
        !isProven.has(place) &&
        !isStray(key, own, false);
      if (isDeclared || isOther) found.push({ coordinate: [...path], value });
    });
    return found;
  };
  /** Whether `own` is `value` with some texts masked or spelled as references, in the same order. */
  const isMaskedCopy = (own: unknown, value: unknown): boolean => {
    if (typeof own === 'string' && isSecretText(own)) return true;
    if (Array.isArray(own)) {
      return (
        Array.isArray(value) &&
        own.length === value.length &&
        own.every((item, i) => isMaskedCopy(item, value[i]))
      );
    }
    if (!isPlainObject(own)) return own === value;
    return Object.entries(own).every(([key, child]) => isMaskedCopy(child, childAt(value, key)));
  };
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
    guessedKeys,
    publicTextsMaskedIn,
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
