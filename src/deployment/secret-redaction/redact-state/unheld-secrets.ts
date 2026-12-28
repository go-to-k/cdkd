import { type RecordedSecretValues, SECRET_MASK, resolvedPlaintextOf } from '../pairs.js';
import { isPlainObject } from '../rules.js';
import { mentionsMask, opensDynamicReferenceTo } from '../recorded-secrecy.js';
import { provenPublicValue } from '../mask-only.js';
import { secretReferenceTest, type SecretReferenceTest } from '../off-template-echo/pairing.js';
import { canonicalJson, valueAtCoordinate } from '../noecho-leaves.js';
import { parsedJson } from '../rendered-definition/marked-text.js';
import { parsedYaml } from '../yaml-text.js';
import { deepEqualJsonValue, dynamicReferenceTokens } from '../redact-path.js';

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
  /** Whether a mask of the earlier baseline stands for what only that read was not certain of. */
  readonly opensMasks?: boolean;
}

type Path = readonly (string | number)[];

const at = (bag: unknown, key: string): unknown =>
  isPlainObject(bag) && Object.hasOwn(bag, key) ? bag[key] : undefined;

const hasSecretText = (value: unknown): boolean =>
  typeof value === 'string'
    ? mentionsMask(value) || dynamicReferenceTokens(value).length > 0
    : value !== null && typeof value === 'object' && Object.values(value).some(hasSecretText);

/**
 * In a property with a secret, a read can hold the secret of before a rotation, or one set outside
 * cdkd, and no needle finds either. So a text is stored only where this run sent the property and
 * the read holds each secret, or where the text is the template's or the earlier baseline's. Else
 * the earlier baseline stands there, the reference, or a mask. `read` and `properties` are redacted.
 */
export function withUnheldSecretsReplaced(
  read: Bag,
  properties: unknown,
  secrets: RecordedSecretValues,
  evidence: UnheldSecretEvidence
): Bag {
  if (!isPlainObject(properties)) return read;
  let out: Bag | undefined;
  for (const [key, held] of Object.entries(read)) {
    let next: unknown;
    try {
      next = settledValue(held, key, properties, secrets, evidence);
    } catch {
      // AWS has the update already: the deploy goes on without a baseline there.
      next = evidence.isFreshRead ? SECRET_MASK : held;
    }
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

function settledValue(
  held: unknown,
  key: string,
  properties: Bag,
  secrets: RecordedSecretValues,
  { isFreshRead, isCreated = false, earlier }: UnheldSecretEvidence
): unknown {
  // A plain `ssm` reference can name a public parameter: a value state holds there stays.
  const onStored: SecretJudge = {
    secrets,
    isSecret: (token) => !opensDynamicReferenceTo(token, 'ssm'),
  };
  const source = at(properties, key);
  const before = at(earlier?.properties, key);
  // The secret can come from another property, as in a definition with its substitutions.
  const isDerived = ![source, before].some(hasSecretText);
  const onRead: SecretJudge = {
    secrets,
    isSecret: secretReferenceTest((token) => provenPublicValue(secrets, token)),
    opensMasks: isDerived,
  };
  const judge = isFreshRead ? onRead : onStored;
  const stored = at(earlier?.observedProperties, key);
  if (held === SECRET_MASK) return held;
  if (![source, before, stored].some((value) => hasMask(value) || holdsSecret(value, judge))) {
    return held;
  }
  if (!isFreshRead || isCreated) {
    const placed = withKnownOnly(held, source, undefined, judge, true);
    // A mask in a stored baseline that no read made is drift nobody can clear.
    return !isFreshRead && maskPaths(placed).length > maskPaths(held).length ? held : placed;
  }
  // An older cdkd can have stored the other value there already.
  const was =
    withKnownOnly(stored, before ?? source, undefined, onStored, true) === stored
      ? stored
      : undefined;
  const isSent = earlier !== undefined && isChanged(key, earlier.properties, properties, isDerived);
  if (isSent && holdsSecretsOf(held, source ?? before, judge)) return held;
  if (isKnown(held, [source, was], judge) && (isSent || !lacksTokensOf(held, was, judge))) {
    return held;
  }
  const unsettled = earlier?.unsettledProperties;
  const isUnsettled = Array.isArray(unsettled) && unsettled.includes(key);
  return isSent || isUnsettled || was === undefined || unmasks(was, held)
    ? withKnownOnly(held, source, was, judge, false)
    : structuredClone(was);
}

function isChanged(key: string, before: unknown, properties: Bag, isDerived: boolean): boolean {
  const names = [before, properties].flatMap((bag) =>
    isPlainObject(bag) ? Object.keys(bag).filter((name) => hasSecretText(bag[name])) : []
  );
  return [key, ...(isDerived ? names : [])].some(
    (name) => !deepEqualJsonValue(at(before, name), at(properties, name))
  );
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

const holdsSecret = (value: unknown, judge: SecretJudge): boolean =>
  tokenCounts(value, judge).size > 0;

const holdsSecretsOf = (held: unknown, source: unknown, judge: SecretJudge): boolean =>
  !lacksTokensOf(held, source, judge) && maskPaths(held).length >= maskPaths(source).length;

/** Whether each text of `held` is one of `from`, under the same member or in the same list. */
function isKnown(held: unknown, from: readonly unknown[], judge: SecretJudge): boolean {
  if (held === undefined || held === null || held === SECRET_MASK) return true;
  if (judge.opensMasks === true && from.includes(SECRET_MASK)) return true;
  if (Array.isArray(held)) {
    const items = from.map(parsed).filter(Array.isArray).flat();
    return held.every((item) => isKnown(item, items, judge));
  }
  if (isPlainObject(held)) {
    const bags = from.map(parsed).filter(isPlainObject);
    return Object.entries(held).every(([key, value]) =>
      isKnown(
        value,
        bags.filter((bag) => Object.hasOwn(bag, key)).map((bag) => bag[key]),
        judge
      )
    );
  }
  const text = spelled(held, judge);
  return from.some((value) =>
    value !== null && typeof value === 'object'
      ? typeof parsed(held) === 'object' && isKnown(parsed(held), [value], judge)
      : text === spelled(value, judge) || isStarred(held, value)
  );
}

/** A document can be declared as text and returned parsed, or the other way round. */
function parsed(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const document = parsedJson(value) ?? parsedYaml(value);
  return document !== null && typeof document === 'object' ? document : value;
}

/** One spelling for each secret, and the value for each public reference. */
function spelled(value: unknown, { secrets }: SecretJudge): string {
  const text = String(value);
  return dynamicReferenceTokens(text).reduce((out, token) => {
    const plaintext = resolvedPlaintextOf(secrets, token);
    const first = plaintext === undefined ? undefined : secrets.get(plaintext);
    return out.replace(token, () => provenPublicValue(secrets, token) ?? first ?? token);
  }, text);
}

/**
 * `held` with the reference or a mask for each text that is not known. `isTrusted` is for a value
 * that can hold nothing of before a rotation beside its secrets: only a lost secret is replaced.
 */
function withKnownOnly(
  held: unknown,
  source: unknown,
  was: unknown,
  judge: SecretJudge,
  isTrusted: boolean
): unknown {
  if (isKnown(held, [source, was], judge)) return held;
  const declared = parsed(source);
  const earlier = parsed(was);
  if (isPlainObject(held)) {
    const entries = Object.entries(held).map(([key, value]) => [
      key,
      withKnownOnly(value, at(declared, key), at(earlier, key), judge, isTrusted),
    ]);
    return entries.some(([key, value]) => value !== held[key as string])
      ? Object.fromEntries(entries)
      : held;
  }
  if (isTrusted && !lacksTokensOf(held, source, judge)) return held;
  if (!Array.isArray(held)) {
    return typeof source === 'string' && holdsSecret(source, judge) ? source : SECRET_MASK;
  }
  const own = Array.isArray(declared) ? (declared as unknown[]) : [];
  const old = Array.isArray(earlier) ? (earlier as unknown[]) : [];
  const moved = held.filter((item, i) => !isKnown(item, [own[i], old[i]], judge));
  // With every other item in its own place, the one left stands in its own place too.
  const isOneLeft = moved.length === 1 && held.length === own.length;
  return held.map((item, i) => {
    if (isKnown(item, [...own, ...old], judge)) return item as unknown;
    return isOneLeft ? withKnownOnly(item, own[i], old[i], judge, isTrusted) : SECRET_MASK;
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
