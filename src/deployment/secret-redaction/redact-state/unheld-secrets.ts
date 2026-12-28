import { type RecordedSecretValues, SECRET_MASK, resolvedPlaintextOf } from '../pairs.js';
import { isPlainObject } from '../rules.js';
import { mentionsMask, opensDynamicReferenceTo } from '../recorded-secrecy.js';
import { provenPublicValue } from '../mask-only.js';
import { secretReferenceTest, type SecretReferenceTest } from '../off-template-echo/pairing.js';
import { canonicalJson, valueAtCoordinate } from '../noecho-leaves.js';
import { refuseUncertifiedReadbackPositions } from '../readback-certification.js';
import {
  deepEqualJsonValue,
  dynamicReferenceTokens,
  hasPlainPrototype,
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
  readonly earlier?: EarlierRecord | undefined;
}

/**
 * Rewrites the baseline of `record`, which the caller owns. Runs after every other redaction: a
 * reference put back earlier would vouch for what is beside it.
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
}

const at = (bag: unknown, key: string): unknown =>
  isPlainObject(bag) && Object.hasOwn(bag, key) ? bag[key] : undefined;

/**
 * A read that lacks a secret the record places there holds another value: the one before a
 * rotation, or one set outside cdkd. No needle finds it, so it is never stored: the earlier
 * baseline stands there, else the reference, else a mask. `read` and `properties` are redacted.
 */
export function withUnheldSecretsReplaced(
  read: Bag,
  properties: unknown,
  secrets: RecordedSecretValues,
  { isFreshRead, earlier }: UnheldSecretEvidence
): Bag {
  if (!isPlainObject(properties)) return read;
  const onRead: SecretJudge = {
    secrets,
    isSecret: secretReferenceTest((token) => provenPublicValue(secrets, token)),
  };
  // A plain `ssm` reference can name a public parameter: a value state holds there stays.
  const onStored: SecretJudge = {
    secrets,
    isSecret: (token) => !opensDynamicReferenceTo(token, 'ssm'),
  };
  let out: Bag | undefined;
  for (const [key, held] of Object.entries(read)) {
    if (held === SECRET_MASK) continue;
    const source = at(properties, key);
    const was = earlierValueOf(earlier, properties, key, onStored);
    const isStored = !isFreshRead || deepEqualJsonValue(held, at(earlier?.observedProperties, key));
    const judge = isStored ? onStored : onRead;
    const isLost =
      !holdsOnlyDeclaredItems(held, source) &&
      (lacksSecret(held, source, judge) ||
        lacksTokensOf(held, was, judge) ||
        maskCount(held) < Math.min(maskCount(was), maskCount(source)));
    if (!isLost) continue;
    const next =
      was ??
      referencesIn(held, source) ??
      // A mask in a stored baseline that no read made is drift nobody can clear.
      (isFreshRead ? refuseUncertifiedReadbackPositions(held, source, secrets, true) : held);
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
  return lacksSecret(was, at(properties, key), judge) ? undefined : structuredClone(was);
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

function maskCount(value: unknown): number {
  if (value === SECRET_MASK) return 1;
  if (value === null || typeof value !== 'object') return 0;
  return Object.values(value).reduce((sum: number, item) => sum + maskCount(item), 0);
}

function lacksTokensOf(held: unknown, from: unknown, judge: SecretJudge): boolean {
  const wanted = tokenCounts(from, judge);
  if (wanted.size === 0) return false;
  const found = tokenCounts(held, judge);
  return [...wanted].some(([id, count]) => (found.get(id) ?? 0) < count);
}

/** A list whose every item is masked or declared as is, in any order, holds nothing to hide. */
function holdsOnlyDeclaredItems(held: unknown, source: unknown): boolean {
  if (!Array.isArray(held) || !Array.isArray(source) || !held.includes(SECRET_MASK)) return false;
  return held.every(
    (item) => item === SECRET_MASK || source.some((declared) => deepEqualJsonValue(item, declared))
  );
}

/** A member the read omits is one AWS does not return. */
function lacksSecret(held: unknown, source: unknown, judge: SecretJudge): boolean {
  if (held === undefined || held === null || held === SECRET_MASK) return false;
  if (!lacksTokensOf(held, source, judge) || holdsOnlyDeclaredItems(held, source)) return false;
  // A text AWS returns parsed: the document pass judged each secret of it.
  if (typeof source === 'string' && typeof held === 'object') return false;
  if (isPlainObject(held) && isPlainObject(source)) {
    return Object.keys(source).some(
      (key) => Object.hasOwn(held, key) && lacksSecret(held[key], source[key], judge)
    );
  }
  if (Array.isArray(held) && Array.isArray(source) && held.length === source.length) {
    return source.some((item, i) => lacksSecret(held[i], item, judge));
  }
  return true;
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

function referencesIn(held: unknown, source: unknown): unknown {
  if (typeof source !== 'string' || held === null || typeof held !== 'object') {
    return withReferences(held, source, false);
  }
  // A text AWS returns parsed: a secret in it can have made members of its own.
  let document: unknown;
  try {
    document = JSON.parse(source);
  } catch {
    return undefined;
  }
  return hasSameMembers(held, document) ? withReferences(held, document, false) : undefined;
}

function hasSameMembers(held: unknown, declared: unknown): boolean {
  if (held === null || typeof held !== 'object' || declared === null) return true;
  if (typeof declared !== 'object' || Array.isArray(held) !== Array.isArray(declared)) return false;
  return Object.entries(held).every(
    ([key, value]) => Object.hasOwn(declared, key) && hasSameMembers(value, (declared as Bag)[key])
  );
}

/**
 * `held` with the declared text at each place of a secret; `undefined` where the places are not
 * certain. In a list (`inList`) only the values beside them tell the items apart.
 */
function withReferences(held: unknown, source: unknown, inList: boolean): unknown {
  if (!subtreeHasDynamicReference(source)) {
    return !inList || deepEqualJsonValue(held, source) ? held : undefined;
  }
  if (held === undefined || held === null || held === SECRET_MASK) return inList ? undefined : held;
  if (typeof source === 'string') {
    if (typeof held === 'object') return undefined;
    if (isStarred(held, source)) return held;
    return !inList || fitsAround(String(held), source) ? source : undefined;
  }
  if (Array.isArray(source)) {
    if (!Array.isArray(held) || held.length !== source.length) return undefined;
    const items = source.map((item, i) => withReferences(held[i], item, true));
    const [open, ...others] = [...items.keys()].filter((i) => items[i] === undefined);
    // The one item left stands for the one declared item left.
    if (open !== undefined && others.length === 0) {
      items[open] = withReferences(held[open], source[open], false);
    }
    return items.includes(undefined) ? undefined : items;
  }
  if (!isPlainObject(source) || !isPlainObject(held) || !hasPlainPrototype(held)) return undefined;
  const out = Object.create(null) as Bag;
  for (const [key, value] of Object.entries(held)) {
    out[key] = Object.hasOwn(source, key) ? withReferences(value, source[key], inList) : value;
    if (out[key] === undefined && value !== undefined) return undefined;
  }
  const isOmitted = (key: string): boolean =>
    !Object.hasOwn(held, key) && subtreeHasDynamicReference(source[key]);
  return inList && Object.keys(source).some(isOmitted) ? undefined : out;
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
