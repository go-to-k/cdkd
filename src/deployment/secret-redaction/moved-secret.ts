import { identityKeyFor } from './identity-keys.js';
import { SECRET_MASK } from './pairs.js';
import { isMaskLeaf, mentionsMask } from './recorded-secrecy.js';
import { dynamicReferenceSpans } from './redact-path/reference-tokens.js';
import { escapeRegExp, isPlainObject } from './rules.js';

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
  readonly resolved?: Bag | undefined;
  readonly properties: Bag;
  /** Paths a read never returns, `*` for each item of a list: their absence tells nothing. */
  readonly neverRead?: ReadonlyArray<readonly string[]> | undefined;
  /** Texts that are public even where a secret has the same value, such as the Region. */
  readonly publicTokens?: ReadonlySet<string> | undefined;
  /** Properties whose secrets another pass finds by their place. */
  readonly placed?: ReadonlySet<string>;
  /** Places of `baseline` that state records as secret, where the template may declare none. */
  readonly maskedLeaves?: ReadonlyArray<Path> | undefined;
  /** Whether `baseline` is the template, which lacks the members AWS adds. */
  readonly isTemplate?: boolean;
}

export interface MovedSecretTest {
  /** Whether `value`, read back at `path`, shows a text that may be a secret of another place. */
  value(path: Path, value: unknown): boolean;
  /** The same of one key name. */
  name(key: string, name: string): boolean;
  /** Whether a secret of the record belongs at `path`, where the other passes find it. */
  isPlace(path: Path): boolean;
  /** Whether `text` holds a secret that stands at a place of the record. */
  isCopy(key: string, text: string): boolean;
  /** Whether a secret of the property `key` is missing, or a list there does not tell which it is. */
  isLost(key: string): boolean;
  /** Whether AWS returned `text` at `path` in a list, as a secret or what may be one. */
  isFoundInList(path: Path, text: string): boolean;
  /** The properties with a list that does not tell which text is the secret. */
  unsureKeys(): string[];
  /** The properties with a text in a list that is masked, as AWS or a person may have added it. */
  filledKeys(): string[];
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

/** A place in a list whose items AWS may return in any order. */
const memberOf = (path: Path): string =>
  JSON.stringify(path.map((segment) => (typeof segment === 'number' ? '*' : segment)));

/** The value of each reference in `text`, whose resolved form is `value`. */
function referenceValuesIn(text: string, value: string): string[] {
  const spans = dynamicReferenceSpans(text);
  const around = [0, ...spans.map(({ end }) => end)].map((from, i) =>
    escapeRegExp(text.slice(from, spans[i]?.start))
  );
  return new RegExp(`^${around.join('(.+?)')}$`, 's').exec(value)?.slice(1) ?? [];
}

/** `value` as it stands in base64, at any offset, in a URL and in JSON. */
function encodingsOf(value: string): string[] {
  const bytes = Buffer.from(value, 'utf8');
  const encoded = [0, 1, 2].flatMap((pad) => {
    const text = Buffer.concat([Buffer.alloc(pad), bytes]).toString('base64');
    const core = text.slice(Math.ceil((8 * pad) / 6), Math.floor((8 * (pad + bytes.length)) / 6));
    return [core, core.replaceAll('+', '-').replaceAll('/', '_')];
  });
  const inUrl = encodeURIComponent(value.replace(/\p{Surrogate}/gu, '\ufffd'));
  return [inUrl, JSON.stringify(value).slice(1, -1), ...encoded].filter(
    (own) => own !== value && own.length >= MIN_PART_LENGTH
  );
}

/** The texts in `value`, if it is a JSON document, which a secret can be. */
function membersOf(value: string): string[] {
  const texts: string[] = [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed !== null && typeof parsed === 'object') {
      eachText(parsed, (text, _path, isKey) => {
        if (!isKey && text.length >= MIN_PART_LENGTH) texts.push(text);
      });
    }
  } catch {
    return [];
  }
  return texts;
}

/** Items by their member. */
function byMember<T extends { path: Path }>(leaves: readonly T[]): Map<string, T[]> {
  const members = new Map<string, T[]>();
  for (const leaf of leaves) {
    const member = memberOf(leaf.path);
    members.set(member, [...(members.get(member) ?? []), leaf]);
  }
  return members;
}

const memberAndText = ({ path, text }: { path: Path; text: string }): string =>
  JSON.stringify([memberOf(path), text]);

/** The name of a schema member, `S3Config` or `s3BackupMode` say. */
const MEMBER_NAME = /^(?:[A-Z][A-Za-z0-9]*|[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+)$/;
/** A host or header name in the case and with the trailing dot AWS may give it. */
const folded = (text: string): string => text.toLowerCase().replace(/\.$/, '');
/** Words, as in the keys of a map that AWS fills: `mode`, `max-size`. */
const WORDS = /^[A-Za-z]+(?:[-_.:][A-Za-z]+)*$/;

/**
 * Whether AWS can have added each of `names`. A name cannot be masked, so one that looks like
 * nothing AWS adds may be a secret that someone moved there.
 */
function areNamesOfAws(names: readonly { path: Path; text: string }[], declared: unknown): boolean {
  const siblings = new Map<string, string[]>();
  eachText(declared, (text, path, isKey) => {
    const parent = memberOf(path.slice(0, -1));
    if (isKey) siblings.set(parent, [...(siblings.get(parent) ?? []), text]);
  });
  return names.every(({ path, text }) => {
    const beside = siblings.get(memberOf(path.slice(0, -1)));
    const isStructure = beside?.every((own) => /^[A-Z][A-Za-z0-9]*$/.test(own)) === true;
    return MEMBER_NAME.test(text) || (!isStructure && WORDS.test(text));
  });
}

/**
 * `value` with the mask for each function around a secret. State can hold one that no deploy
 * resolved, and AWS returns its result, one text that may show the secret.
 */
function withFunctionsMasked(value: unknown, hasSecret: (value: unknown) => boolean): unknown {
  if (Array.isArray(value)) return value.map((item) => withFunctionsMasked(item, hasSecret));
  if (!isPlainObject(value)) return value;
  const names = Object.keys(value);
  if (names.length === 1 && names[0]!.startsWith('Fn::') && hasSecret(value)) return SECRET_MASK;
  return Object.fromEntries(
    Object.entries(value).map(([name, child]) => [name, withFunctionsMasked(child, hasSecret)])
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
    maskedLeaves = [],
    isTemplate = false,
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
    if (isSecretText(text)) return true;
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
  const isShared = (text: string): boolean =>
    publicTokens?.has(text) === true || COMMON_VALUE.test(text);
  /** By property, the known values that are missing from their places. */
  const gone = new Map<string, string[]>();
  /** By property, what a new text there must not hold: encodings and other texts of a known value. */
  const traces = new Map<string, string[]>();
  const wholes = new Map<string, string[]>();
  const add = (values: Map<string, string[]>, key: string, own: readonly string[]): void =>
    void values.set(key, [...(values.get(key) ?? []), ...own]);
  /** Nothing tells a part of a value that left its place, or that a list has, from a new text. */
  const addWhole = (key: string, value: string, leaf: string): void => {
    for (const own of new Set([value, ...referenceValuesIn(leaf, value)])) {
      if (isShared(own) || wholes.get(key)?.includes(own) === true) continue;
      add(wholes, key, [own]);
      const members = [...new Set(membersOf(own))].filter((member) => !isShared(member));
      add(traces, key, [own, ...members, ...members.flatMap(encodingsOf)]);
    }
  };
  const lose = (key: string, value: string, leaf: string): void => {
    add(gone, key, [value]);
    addWhole(key, value, leaf);
  };
  const miss = (key: string, path: Path, leaf: unknown): void => {
    const value = mentionsMask(String(leaf)) ? undefined : resolvedAt(key, path);
    if (value === undefined) lost.add(key);
    else lose(key, value, String(leaf));
  };
  /** The places below a list where AWS returned what may be a secret. */
  const foundInLists = new Set<string>();
  /** The properties with a list that does not tell which text is the secret, and by property what they show. */
  const unsure = new Set<string>();
  const unproven = new Map<string, Set<string>>();
  const filled = new Set<string>();
  const isRecorded = new Set(maskedLeaves.map((path) => JSON.stringify(path)));
  const isInList = (path: Path): boolean => path.some((segment) => typeof segment === 'number');
  const learnValue = (value: string, leaf: string): void => {
    if (publicTokens?.has(value) === true || COMMON_VALUE.test(value)) return;
    (mentionsMask(leaf) ? needles : known).add(value);
  };
  const learnAt = (key: string, leaf: unknown, now: unknown, path: Path): void => {
    recorded.add(String(leaf));
    const value = resolvedAt(key, path);
    if (value !== undefined) learnValue(value, String(leaf));
    places.add(JSON.stringify([key, ...path]));
    if (!learn(key, now, leaf)) miss(key, path, leaf);
    else if (value !== undefined && holdsReference(String(leaf)) && now !== value) {
      lose(key, value, String(leaf));
    } else if (value === undefined && record.resolved !== undefined && typeof now === 'string') {
      // The value was rotated, so no other pass looks for the one that AWS holds.
      for (const own of [now, ...referenceValuesIn(String(leaf), now)]) {
        if (publicTokens?.has(own) !== true && !COMMON_VALUE.test(own)) needles.add(own);
      }
    }
  };
  const hasSecret = (value: unknown): boolean => secretLeavesOf(value).length > 0;
  /** What the template declares below `declared`, where a secret text covers all of its place. */
  const declaredBelow = (declared: unknown, segment: string | number): unknown =>
    typeof declared === 'string' && isSecretText(declared) ? declared : childAt(declared, segment);
  const isRecordedBelow = (path: Path): boolean =>
    maskedLeaves.some((own) => path.every((segment, i) => own[i] === segment));
  /**
   * Finds each secret of `held` in `now`, the value AWS returned for the same place. Only the
   * template or a recorded place tells a secret: a snapshot can mask public texts too.
   */
  const locate = (
    key: string,
    [held, now, declared]: readonly [unknown, unknown, unknown],
    path: Path
  ): void => {
    if (!hasSecret(held) || !(hasSecret(declared) || isRecordedBelow([key, ...path]))) return;
    if (isPlainObject(held)) {
      for (const [own, child] of Object.entries(held)) {
        locate(key, [child, childAt(now, own), declaredBelow(declared, own)], [...path, own]);
      }
    } else if (Array.isArray(held)) {
      locateInList(key, [held, now, declared], path);
    } else learnAt(key, held, now, path);
  };
  type Leaf = { path: Path; text: string; isKey: boolean };
  const leavesOf = (value: unknown): Leaf[] => {
    const leaves: Leaf[] = [];
    eachText(value, (text, path, isKey) => leaves.push({ path, text, isKey }));
    return leaves;
  };
  /**
   * The same in a list. No name or index tells which of its texts is the secret, as a person can
   * have given the item another one. So its secrets are sure only while nothing else is new there.
   */
  const locateInList = (
    key: string,
    [held, now, declared]: readonly [readonly unknown[], unknown, unknown],
    at: Path
  ): void => {
    const heldLeaves = leavesOf(held).filter(({ isKey }) => !isKey);
    const heldMembers = byMember(heldLeaves);
    const template = leavesOf(declared).filter(({ isKey }) => !isKey);
    const templateMembers = byMember(template);
    const isWhole = typeof declared === 'string' && isSecretText(declared);
    const live = leavesOf(now);
    // The value of a resolved reference is known, so nothing has to tell it from another text.
    const accounted = new Set<string>();
    const resolvedCount = new Map<string, number>();
    const found: string[] = [];
    for (const { path, text } of heldLeaves) {
      if (!isSecretText(text)) continue;
      recorded.add(text);
      const value = resolvedAt(key, [...at, ...path]);
      if (value === undefined) continue;
      learnValue(value, text);
      if (mentionsMask(text)) continue;
      const member = memberOf(path);
      resolvedCount.set(member, (resolvedCount.get(member) ?? 0) + 1);
      const own = live.find(
        (leaf) => !leaf.isKey && leaf.text === value && memberOf(leaf.path) === member
      );
      if (own === undefined) lose(key, value, text);
      else {
        addWhole(key, value, text);
        accounted.add(JSON.stringify(own.path));
        found.push(text);
      }
    }
    /** By member, how many secrets the list has. */
    const secrets = new Map<string, number>();
    for (const [member, leaves] of templateMembers) {
      const own = leaves.filter(({ text }) => isSecretText(text));
      const references = own.filter(({ text }) => !mentionsMask(text)).length;
      const count = own.length - Math.min(references, resolvedCount.get(member) ?? 0);
      if (count > 0 && !isWhole) secrets.set(member, count);
    }
    for (const [member, leaves] of heldMembers) {
      const count = leaves.filter(
        ({ path, text }) =>
          mentionsMask(text) && isRecorded.has(JSON.stringify([key, ...at, ...path]))
      ).length;
      if (count > (secrets.get(member) ?? 0) && !isWhole) secrets.set(member, count);
    }
    // Each reference of a whole document stands in it, so no other text there can be a secret.
    const isFoundWhole =
      isWhole &&
      !mentionsMask(declared) &&
      dynamicReferenceSpans(declared).every(({ start, end }) =>
        found.some((text) => text.includes(declared.slice(start, end)))
      );
    if (isFoundWhole || (secrets.size === 0 && !isWhole)) return;
    const liveTexts = new Set(live.filter(({ isKey }) => !isKey).map(memberAndText));
    const foldedAt = ({ path, text }: Leaf): string => memberAndText({ path, text: folded(text) });
    const liveFolded = new Set(live.filter(({ isKey }) => !isKey).map(foldedAt));
    // What the template declares and AWS spells anew.
    const respelled = new Set(
      template
        .filter(
          (leaf) => isTemplate && !isSecretText(leaf.text) && !liveTexts.has(memberAndText(leaf))
        )
        .map(foldedAt)
    );
    const isPublic = (leaf: Leaf): boolean =>
      textsOf(key).has(leaf.text) || (!leaf.isKey && respelled.has(foldedAt(leaf)));
    const fresh = live.filter(
      (leaf) =>
        !isPublic(leaf) &&
        !accounted.has(JSON.stringify(leaf.path)) &&
        (!isShared(leaf.text) || (!leaf.isKey && (isWhole || secrets.has(memberOf(leaf.path)))))
    );
    const names = fresh.filter(({ isKey }) => isKey);
    const values = byMember(fresh.filter(({ isKey }) => !isKey));
    const find = ({ path, text }: Leaf): void => {
      foundInLists.add(JSON.stringify([key, ...at, ...path]));
      if (!isSecretText(text) && !isShared(text)) needles.add(text);
    };
    if (isWhole) {
      for (const leaves of values.values()) leaves.forEach(find);
      if (values.size === 0) {
        lost.add(key);
        unsure.add(key);
      }
      return;
    }
    const masksAt = (member: string): number =>
      heldMembers.get(member)?.filter(({ text }) => isSecretText(text)).length ?? 0;
    const liveMembers = byMember(live.filter(({ isKey }) => !isKey));
    const growthOf = (member: string): number =>
      (liveMembers.get(member)?.length ?? 0) - (heldMembers.get(member)?.length ?? 0);
    let isSure = names.length === 0 || (isTemplate && areNamesOfAws(names, declared));
    const isMaskedBefore = (member: string, count: number): boolean =>
      growthOf(member) <= 0 && count <= masksAt(member);
    for (const [member, count] of secrets) {
      const found = values.get(member) ?? [];
      if (found.length < Math.min(count, masksAt(member))) {
        lost.add(key);
        isSure = false;
      }
      if (found.filter(({ text }) => isSecretText(text)).length < count) found.forEach(find);
      if (found.length === 0) continue;
      const isMissing = (heldMembers.get(member) ?? []).some(
        (leaf) =>
          !isSecretText(leaf.text) &&
          !liveTexts.has(memberAndText(leaf)) &&
          !(isTemplate && liveFolded.has(foldedAt(leaf)))
      );
      // Of fewer texts than masks, no one tells which mask left.
      const isShrunk = growthOf(member) < 0 && masksAt(member) > count;
      if (isMissing || isShrunk) isSure = false;
      else if (found.length > count) {
        // A first snapshot masks the texts of an item that AWS added, as one may be the secret.
        if (isTemplate || isMaskedBefore(member, found.length)) filled.add(key);
        else isSure = false;
      }
    }
    for (const [member, leaves] of values) {
      // While each secret returns, a text AWS added elsewhere is saved, so that drift compares it.
      if (secrets.has(member) || isTemplate) continue;
      if (!isMaskedBefore(member, leaves.length)) isSure = false;
      else {
        leaves.forEach(({ path }) => foundInLists.add(JSON.stringify([key, ...at, ...path])));
        filled.add(key);
      }
    }
    const shown = unproven.get(key) ?? new Set<string>();
    if (!isSure) unsure.add(key);
    for (const leaf of fresh) {
      const isOwn = isTemplate || secrets.has(memberOf(leaf.path));
      if (!isSure || (!leaf.isKey && !isOwn)) shown.add(leaf.text);
    }
    unproven.set(key, shown);
  };
  for (const [key, stored] of Object.entries(baseline)) {
    if (live[key] === undefined || live[key] === null || isNeverRead([key], neverRead)) continue;
    eachText(stored, (text, path, isKey) => {
      const value = isKey || !holdsReference(text) ? undefined : resolvedAt(key, path);
      if (value === undefined) return;
      learnValue(value, text);
      for (const own of referenceValuesIn(text, value)) learnValue(own, text);
      for (const own of [value, ...referenceValuesIn(text, value)]) {
        add(traces, key, encodingsOf(own));
      }
    });
    const [held, declared] = [stored, properties[key]].map((value) =>
      withFunctionsMasked(withoutNeverRead(value, [key], neverRead), hasSecret)
    );
    locate(key, [held, live[key], declared], []);
  }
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
      // Before a first snapshot, the secret can stand at any member that the template lacks, and
      // the mask that snapshot got there stays.
      const beside = textsAt(properties, path);
      const recordedTexts = textsAt(baseline, path);
      // A snapshot without the mask of a declared secret never read it, so it proves no text public.
      const isRecorded = recordedTexts.some(isMaskLeaf) || beside.some(isSecretText);
      const isKnown =
        (!isTemplate && (recordedTexts.includes(own) || !isRecorded)) ||
        beside.some((other) => folded(other) === folded(own));
      if (!isKnown && !beside.some(isSecretText)) filled.add(key);
      const isOther =
        isKnown &&
        !lost.has(key) &&
        !gone.has(key) &&
        !unsure.has(key) &&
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
  const isNew = (key: string, own: string): boolean =>
    placed?.has(key) !== true && !isMaskLeaf(own) && !recorded.has(own) && !textsOf(key).has(own);
  const isLearned = (own: string, isName: boolean, isOwn = false): boolean =>
    needles.has(own) ||
    (!isOwn && known.has(own)) ||
    parts.some((part) => own.includes(part)) ||
    (isName && knownParts.some((part) => own.includes(part)));
  const isOfKnownValue = (key: string, own: string): boolean =>
    [gone, traces].some((texts) => texts.get(key)?.some((text) => own.includes(text)) === true) ||
    (own.length >= MIN_PART_LENGTH &&
      wholes.get(key)?.some((value) => value.includes(own)) === true);
  const isStray = (key: string, own: string, isName: boolean, isOwn = false): boolean =>
    isNew(key, own) &&
    (lost.has(key) ||
      unproven.get(key)?.has(own) === true ||
      isOfKnownValue(key, own) ||
      isLearned(own, isName, isOwn));
  return {
    name: (key, own) => isStray(key, own, true),
    isPlace,
    isCopy: (key, own) => isNew(key, own) && isLearned(own, false),
    // The bag of a caller can have the order of the snapshot, so the place alone is no proof.
    isFoundInList: (path, text) =>
      placed?.has(String(path[0])) !== true &&
      foundInLists.has(JSON.stringify(path)) &&
      String(valueAt(live, path) as string) === text,
    unsureKeys: () => [...unsure].filter((key) => placed?.has(key) !== true),
    filledKeys: () => [...filled].filter((key) => placed?.has(key) !== true),
    publicTextsMaskedIn,
    isLost: (key) => (lost.has(key) || unsure.has(key)) && placed?.has(key) !== true,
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

/**
 * Tells the members of a list whose every declared secret `snapshot` masks in the item of the same
 * name. The mask of an earlier version can also stand at the declared index, while AWS returned the
 * value at another: a list without such names proves nothing.
 */
function settledMembersOf(
  snapshot: Bag,
  properties: Bag,
  isSecretText: (text: string) => boolean
): (list: Path, member: string) => boolean {
  return (list, member) => {
    const [held, declared] = [valueAt(snapshot, list), valueAt(properties, list)];
    if (!Array.isArray(held) || !Array.isArray(declared)) return false;
    const name = identityKeyFor(held, declared);
    if (name === undefined) return false;
    let isSettled = true;
    eachText(declared, (text, path, isKey) => {
      if (isKey || memberOf(path) !== member || !isSecretText(text)) return;
      const own = childAt(declared[Number(path[0])], name);
      const item: unknown = held.find((other) => childAt(other, name) === own);
      const now = valueAt(item, path.slice(1));
      isSettled &&= typeof now === 'string' && isSecretText(now);
    });
    return isSettled;
  };
}

/**
 * The places where `snapshot` holds, or may hold, a secret in clear, as an earlier version could
 * save it: the declared and the recorded ones, each copy of what stands there, and in a list each
 * text at the member of a secret that the template does not declare in clear.
 */
export function clearSecretsIn(
  snapshot: Bag,
  record: Pick<MovedSecretRecord, 'properties' | 'publicTokens' | 'placed' | 'maskedLeaves'>,
  isSecretReference: (token: string) => boolean
): (string | number)[][] {
  const { properties, maskedLeaves = [], ...rest } = record;
  const isSecretText = (text: string): boolean =>
    mentionsMask(text) ||
    dynamicReferenceSpans(text).some(({ start, end }) => isSecretReference(text.slice(start, end)));
  const isSettled = settledMembersOf(snapshot, properties, isSecretText);
  const listOf = (path: Path): Path =>
    path.slice(
      0,
      path.findIndex((own) => typeof own === 'number')
    );
  const isListed = (path: Path): boolean => path.some((own) => typeof own === 'number');
  const test = movedSecretTest(
    { ...rest, baseline: properties, properties },
    snapshot,
    isSecretReference
  );
  const isRecorded = new Set(maskedLeaves.map((path) => JSON.stringify(path)));
  const members = new Set<string>();
  const declared = new Set<string>();
  eachText(properties, (text, path, isKey) => {
    if (isKey || !isListed(path)) return;
    const list = listOf(path);
    if (!isSecretText(text)) declared.add(JSON.stringify([list, text]));
    else if (!isSettled(list, memberOf(path.slice(list.length)))) members.add(memberOf(path));
  });
  const isUndeclared = (path: Path, text: string): boolean =>
    isListed(path) &&
    members.has(memberOf(path)) &&
    !declared.has(JSON.stringify([listOf(path), text]));
  const found: (string | number)[][] = [];
  eachText(snapshot, (text, path, isName) => {
    const key = String(path[0]);
    if (isName || rest.placed?.has(key) === true || isSecretText(text)) return;
    if (
      test.isPlace(path) ||
      test.isFoundInList(path, text) ||
      test.isCopy(key, text) ||
      isRecorded.has(JSON.stringify(path)) ||
      isUndeclared(path, text)
    ) {
      found.push([...path]);
    }
  });
  return found;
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

export function filledPropertiesNote(keys: readonly string[]): string {
  return (
    `${keys.join(', ')} saved with '***' in place of a text in a list that the template does not ` +
    `declare, as it may be the value of a secret. 'cdkd drift' lists it as not compared.`
  );
}

export function keptPropertiesNote(keys: readonly string[]): string {
  return (
    `${keys.join(', ')} left as recorded — AWS shows a text there that may be the value of a ` +
    `secret at another place, so it was not saved. 'cdkd drift' goes on reporting the difference ` +
    `until you undo the change in AWS, or deploy a template that declares it.`
  );
}
