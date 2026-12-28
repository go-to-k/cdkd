import { type RecordedSecretValues, SECRET_MASK, resolvedPlaintextOf } from '../pairs.js';
import { isPlainObject } from '../rules.js';
import { mentionsMask, opensDynamicReferenceTo } from '../recorded-secrecy.js';
import { provenPublicValue } from '../mask-only.js';
import { secretReferenceTest, type SecretReferenceTest } from '../off-template-echo/pairing.js';
import { canonicalJson, valueAtCoordinate } from '../noecho-leaves.js';
import {
  deepEqualJsonValue,
  dynamicReferenceTokens,
  subtreeHasDynamicReference,
} from '../redact-path.js';

type Bag = Record<string, unknown>;

/** The record an in-place write started from, as state holds it. */
export interface EarlierRecord {
  readonly properties?: unknown;
  readonly observedProperties?: unknown;
  readonly unsettledProperties?: unknown;
  readonly observedMaskedLeaves?: unknown;
}

interface UnheldSecretEvidence {
  /** Whether this run read the baseline from AWS. */
  readonly isFreshRead: boolean;
  /** Whether this run made the resource: no value of before a rotation is in it. */
  readonly isCreated?: boolean;
  readonly earlier?: EarlierRecord | undefined;
}

/**
 * Rewrites the baseline of `record`, which the caller owns and has redacted: the masks of the read
 * say what an earlier value may not show.
 */
export function replaceUnheldBaselineSecrets(
  record: {
    observedProperties?: Record<string, unknown>;
    observedMaskedLeaves?: (string | number)[][] | undefined;
  },
  properties: unknown,
  secrets: RecordedSecretValues,
  evidence: UnheldSecretEvidence
): void {
  const read = record.observedProperties;
  if (read === undefined) return;
  if (![properties, evidence.earlier?.properties].some(hasSecretText)) return;
  record.observedProperties = withUnheldSecretsReplaced(read, properties, secrets, evidence);
  const observed = record.observedProperties;
  if (observed === read) return;
  const earlier = evidence.earlier?.observedMaskedLeaves;
  const moved = (Array.isArray(earlier) ? (earlier as (string | number)[][]) : []).filter(
    ([key]) => observed[String(key)] !== read[String(key)]
  );
  const leaves = new Map(
    [...(record.observedMaskedLeaves ?? []), ...moved]
      .filter((path) => mentionsMask(valueAtCoordinate(observed, path)))
      .map((path) => [canonicalJson(path), path])
  );
  if (leaves.size > 0) record.observedMaskedLeaves = [...leaves.values()];
  else delete record.observedMaskedLeaves;
}

interface SecretJudge {
  readonly secrets: RecordedSecretValues;
  readonly isSecret: SecretReferenceTest;
  /** Whether no value of before a rotation can be here: an item more is one AWS added. */
  readonly isJudged?: boolean;
}

type Path = readonly (string | number)[];

const at = (bag: unknown, key: string): unknown =>
  isPlainObject(bag) && Object.hasOwn(bag, key) ? bag[key] : undefined;

const hasSecretText = (value: unknown): boolean =>
  typeof value === 'string'
    ? mentionsMask(value) || dynamicReferenceTokens(value).length > 0
    : value !== null && typeof value === 'object' && Object.values(value).some(hasSecretText);

/**
 * A read that lacks a secret the record places there holds another value: the one before a
 * rotation, or one set outside cdkd. No needle finds it, so it is never stored: the earlier
 * baseline stands there, else the reference, else a mask. `read` and `properties` are redacted.
 */
export function withUnheldSecretsReplaced(
  read: Bag,
  properties: unknown,
  secrets: RecordedSecretValues,
  { isFreshRead, isCreated = false, earlier }: UnheldSecretEvidence
): Bag {
  if (!isPlainObject(properties)) return read;
  const onRead: SecretJudge = {
    secrets,
    isSecret: secretReferenceTest((token) => provenPublicValue(secrets, token)),
    isJudged: isCreated,
  };
  // A plain `ssm` reference can name a public parameter: a value state holds there stays.
  const onStored: SecretJudge = {
    secrets,
    isSecret: (token) => !opensDynamicReferenceTo(token, 'ssm'),
    isJudged: true,
  };
  let out: Bag | undefined;
  for (const [key, held] of Object.entries(read)) {
    if (held === SECRET_MASK) continue;
    const source = at(properties, key);
    const was = earlierValueOf(earlier, properties, key, onStored);
    const isJudged = !isFreshRead || deepEqualJsonValue(held, at(earlier?.observedProperties, key));
    const judge = isJudged ? onStored : onRead;
    const placed = withSecretsPlaced(held, source, judge);
    const isLost =
      placed !== held ||
      (!holdsDeclaredSecrets(held, source, judge) && lacksSecretOf(held, was, source, judge));
    if (!isLost) continue;
    let next = placed;
    if (was !== undefined && !unmasks(was, held)) next = structuredClone(was);
    // A mask in a stored baseline that no read made is drift nobody can clear.
    else if (!isFreshRead && maskPaths(placed).length > maskPaths(held).length) next = held;
    if (next === held) continue;
    out ??= { ...read };
    Object.defineProperty(out, key, {
      value: next,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out ?? read;
}

/** Only where the template still says the same: the update did not send another value there. */
function earlierValueOf(
  earlier: EarlierRecord | undefined,
  properties: Bag,
  key: string,
  judge: SecretJudge
): unknown {
  const was = at(earlier?.observedProperties, key);
  if (earlier === undefined || was === undefined) return undefined;
  const { unsettledProperties: unsettled } = earlier;
  if (Array.isArray(unsettled) && unsettled.includes(key)) return undefined;
  const decides = Object.hasOwn(properties, key)
    ? [key]
    : [
        key,
        ...Object.keys(properties).filter((name) => subtreeHasDynamicReference(properties[name])),
      ];
  if (
    !decides.every((name) => deepEqualJsonValue(at(earlier.properties, name), properties[name]))
  ) {
    return undefined;
  }
  // An older cdkd can have stored the other value there already.
  return withSecretsPlaced(was, at(properties, key), judge) === was ? was : undefined;
}

/** By plaintext, as two spellings of one secret are redacted to one of them. */
function tokenCounts(value: unknown, { secrets, isSecret }: SecretJudge): Map<string, number> {
  const counts = new Map<string, number>();
  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      for (const token of dynamicReferenceTokens(node).filter(isSecret)) {
        const id = resolvedPlaintextOf(secrets, token) ?? token;
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    } else if (node !== null && typeof node === 'object') {
      Object.values(node).forEach(walk);
    }
  };
  walk(value);
  return counts;
}

function lacksTokensOf(held: unknown, from: unknown, judge: SecretJudge): boolean {
  const found = tokenCounts(held, judge);
  return [...tokenCounts(from, judge)].some(([id, count]) => (found.get(id) ?? 0) < count);
}

/**
 * `held` itself where each secret of `source` stands in its place. The name of a member is a
 * certain place, and takes the reference; an item of a list is not, and takes a mask.
 */
function withSecretsPlaced(held: unknown, source: unknown, judge: SecretJudge): unknown {
  if (held === undefined || held === null || held === SECRET_MASK) return held;
  if (tokenCounts(source, judge).size === 0) return held;
  if (Array.isArray(held) && Array.isArray(source)) return withItemsPlaced(held, source, judge);
  if (isPlainObject(held) && isPlainObject(source)) {
    const placed = Object.entries(held).map(([key, value]) => [
      key,
      Object.hasOwn(source, key) ? withSecretsPlaced(value, source[key], judge) : value,
    ]);
    return placed.some(([key, value]) => value !== held[key as string])
      ? Object.fromEntries(placed)
      : held;
  }
  if (typeof source === 'string') {
    // A text AWS returns parsed: the document pass judged each secret of it.
    if (typeof held === 'object' || isStarred(held, source)) return held;
    return lacksTokensOf(held, source, judge) ? source : held;
  }
  return lacksTokensOf(held, source, judge) ? SECRET_MASK : held;
}

function withItemsPlaced(
  held: readonly unknown[],
  source: readonly unknown[],
  judge: SecretJudge
): unknown {
  const holds = (item: unknown, declared: unknown): boolean =>
    withSecretsPlaced(item, declared, judge) === item;
  const isSecret = (declared: unknown): boolean => tokenCounts(declared, judge).size > 0;
  if (held.length === source.length) {
    const lost = source.filter((declared, i) => !holds(held[i], declared));
    if (lost.length === 0) return held;
    const open = source.filter(
      (declared, i) => !holds(held[i], declared) || !isSameItem(held[i], declared)
    );
    // With every other item in its own place, the one left stands in its own place too.
    const isOneLeft = open.length === 1;
    if (isOneLeft || source.every((declared, i) => isSameItem(held[i], declared))) {
      return held.map((item, i) =>
        !isOneLeft && typeof source[i] === 'string' && lost.includes(source[i])
          ? SECRET_MASK
          : withSecretsPlaced(item, source[i], judge)
      );
    }
  }
  const secrets = source.filter(isSecret);
  const free = [...held];
  const isHeld = secrets.every((declared) => {
    const i = free.findIndex((item) => isSameItem(item, declared) && holds(item, declared));
    if (i >= 0) free.splice(i, 1);
    return i >= 0;
  });
  const items = held.map((item) => {
    if (item === SECRET_MASK || source.some((declared) => deepEqualJsonValue(item, declared))) {
      return item;
    }
    const like = secrets.filter((declared) => isSameItem(item, declared));
    if (isHeld && (like.length === 0 || judge.isJudged)) return item;
    return like.some((declared) => holds(item, declared)) ? item : SECRET_MASK;
  });
  return items.some((item, i) => item !== held[i]) ? items : held;
}

/** Whether `held` can be the declared item, by all it says beside its secrets. */
function isSameItem(held: unknown, declared: unknown): boolean {
  if (held === undefined || held === null) return true;
  if (held === SECRET_MASK) return hasSecretText(declared);
  if (typeof declared === 'string' && typeof held !== 'object') {
    return dynamicReferenceTokens(declared).length === 0
      ? String(held) === declared
      : fitsAround(String(held), declared);
  }
  if (Array.isArray(held) && Array.isArray(declared)) {
    return subtreeHasDynamicReference(declared) || deepEqualJsonValue(held, declared);
  }
  if (isPlainObject(held) && isPlainObject(declared)) {
    return Object.keys(declared).every(
      (key) => !Object.hasOwn(held, key) || isSameItem(held[key], declared[key])
    );
  }
  return typeof held !== 'object' && String(held) === String(declared);
}

/** Such a read is as the template says, also where the earlier baseline took an edit. */
function holdsDeclaredSecrets(held: unknown, source: unknown, judge: SecretJudge): boolean {
  return (
    hasSecretText(source) &&
    !lacksTokensOf(held, source, judge) &&
    maskPaths(held).length >= maskPaths(source).length
  );
}

/** Whether a secret the earlier baseline holds is gone from its place, or its place is. */
function lacksSecretOf(held: unknown, was: unknown, source: unknown, judge: SecretJudge): boolean {
  if (!hasSecretText(was)) return false;
  if (typeof was === 'string') {
    if (lacksTokensOf(held, was, judge)) return !isStarred(held, was);
    // Only a value the template masks too: a mask that stands for what is uncertain can go.
    return hasMask(was) && !hasMask(held) && hasMask(source);
  }
  if (Array.isArray(was) && Array.isArray(held) && was.length !== held.length) return true;
  if (held === SECRET_MASK) return tokenCounts(was, judge).size > 0;
  if (typeof held !== 'object' || held === null || was === null || typeof was !== 'object') {
    return held !== undefined && held !== null;
  }
  const hasOther =
    !Array.isArray(held) && Object.keys(held).some((key) => !Object.hasOwn(was, key));
  return Object.entries(was).some(([key, value]) => {
    if (!Object.hasOwn(held, key)) return hasOther && hasSecretText(value);
    // The text of a document has no members: its masks are looked for in all of it.
    const declared = source !== null && typeof source === 'object' ? (source as Bag)[key] : source;
    return lacksSecretOf((held as Bag)[key], value, declared, judge);
  });
}

const hasMask = (value: unknown): boolean => maskPaths(value).length > 0;

function maskPaths(value: unknown, path: Path = []): Path[] {
  if (typeof value === 'string') return mentionsMask(value) ? [path] : [];
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => maskPaths(item, [...path, key]));
}

/** An older cdkd can have stored in clear what the read has masked. */
function unmasks(was: unknown, held: unknown): boolean {
  return maskPaths(held).some((path) => {
    const value = path.reduce<unknown>(
      (node, key) =>
        node !== null && typeof node === 'object' && Object.hasOwn(node, key)
          ? (node as Bag)[key]
          : undefined,
      was
    );
    return value !== undefined && !hasSecretText(value);
  });
}

/** Some services return the declared text with stars for its secret. */
function isStarred(held: unknown, source: unknown): boolean {
  if (typeof held !== 'string' || typeof source !== 'string' || !held.includes('***')) return false;
  const withoutSecrets = dynamicReferenceTokens(source).reduce(
    (text, token) => text.replace(token, () => '***'),
    source
  );
  return held.replace(/\*{3,}/g, () => '***') === withoutSecrets;
}

/** Whether `text` holds what `source` spells around its references. */
function fitsAround(text: string, source: string): boolean {
  let rest = source;
  const pieces = dynamicReferenceTokens(source).map((token) => {
    const end = rest.indexOf(token);
    const piece = rest.slice(0, end);
    rest = rest.slice(end + token.length);
    return piece;
  });
  const [first = '', ...between] = pieces;
  if (text.length < first.length + rest.length) return false;
  if (!text.startsWith(first) || !text.endsWith(rest)) return false;
  let middle = text.slice(first.length, text.length - rest.length);
  for (const piece of between) {
    const start = middle.indexOf(piece);
    if (start < 0) return false;
    middle = middle.slice(start + piece.length);
  }
  return true;
}
