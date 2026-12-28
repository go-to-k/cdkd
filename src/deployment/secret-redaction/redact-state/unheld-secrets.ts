import { type RecordedSecretValues, SECRET_MASK, resolvedPlaintextOf } from '../pairs.js';
import { isPlainObject } from '../rules.js';
import { mentionsMask, opensDynamicReferenceTo } from '../recorded-secrecy.js';
import { provenPublicValue } from '../mask-only.js';
import { secretReferenceTest, type SecretReferenceTest } from '../off-template-echo/pairing.js';
import { observedMaskedLeavesOf } from '../off-template-echo.js';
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
}

interface UnheldSecretEvidence {
  /** Whether this run read the baseline from AWS. */
  readonly isFreshRead: boolean;
  /** Whether this run made the resource: no value of before a rotation is in it. */
  readonly isCreated?: boolean;
  readonly earlier?: EarlierRecord | undefined;
  /** What AWS returned, where the baseline can hold an earlier value in its place. */
  readonly live?: Bag | undefined;
}

/**
 * Rewrites the baseline of `record`, which the caller owns and has redacted: the masks of the read
 * say what an earlier value may not show.
 */
export function replaceUnheldBaselineSecrets(
  record: {
    observedProperties?: Record<string, unknown>;
    observedMaskedLeaves?: unknown;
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
  // Drift passes over a named mask only: any other would stay a difference nobody can clear.
  const others = new Set([read, properties].flatMap((bag) => maskPaths(bag)).map(canonicalJson));
  const placed = maskPaths(observed).filter((path) => !others.has(canonicalJson(path)));
  const leaves = new Map(
    [...(observedMaskedLeavesOf(record) ?? []), ...placed]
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

type Path = (string | number)[];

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
  { isFreshRead, isCreated = false, earlier, live }: UnheldSecretEvidence
): unknown {
  if (held === SECRET_MASK) return held;
  // A plain `ssm` reference can name a public parameter: a value state holds there stays.
  const onStored: SecretJudge = {
    secrets,
    isSecret: (token) => !opensDynamicReferenceTo(token, 'ssm'),
  };
  const onRead: SecretJudge = {
    secrets,
    isSecret: secretReferenceTest((token) => provenPublicValue(secrets, token)),
  };
  const source = at(properties, key);
  const before = at(earlier?.properties, key);
  const judge = isFreshRead ? onRead : onStored;
  const stored = at(earlier?.observedProperties, key);
  if (![source, before, stored].some((value) => hasMask(value) || holdsSecret(value, judge))) {
    return held;
  }
  const parse = parser();
  const template = new Texts([source], onRead, parse);
  if (!isFreshRead || isCreated) {
    if (!lacksTokensOf(held, source, judge)) return held;
    const nothing = new Texts([], judge, parse);
    const placed = withKnownOnly(held, { own: template, other: nothing }, judge, true);
    // A mask in a stored baseline that no read made is drift nobody can clear.
    return !isFreshRead && maskPaths(placed).length > maskPaths(held).length ? held : placed;
  }
  if (deepEqualJsonValue(held, source)) return held;
  // The secret can come from another property, as in a definition with its substitutions.
  const isDerived = ![source, before].some(hasSecretText);
  // An older cdkd can have stored the other value there: a text has to be the template's, or, away
  // from a secret, still be in AWS.
  const was = withKnownOnly(
    stored,
    {
      own: new Texts([before ?? source], onStored, parse),
      other: new Texts([live === undefined ? held : at(live, key)], onStored, parse, true),
      isStored: true,
      isDerived,
    },
    onStored,
    false
  );
  const known: Known = {
    own: template,
    other: new Texts([was], onRead, parse),
    // A mask of the earlier baseline stands for what only that read was not certain of.
    ...(isDerived && { open: new Texts([stored], onRead, parse) }),
  };
  const isSent = earlier !== undefined && isChanged(key, earlier.properties, properties, isDerived);
  if (isSent && holdsSecretsOf(held, source ?? before, judge)) return held;
  if (isKnown(held, known) && (isSent || !lacksTokensOf(held, was, judge))) return held;
  const unsettled = earlier?.unsettledProperties;
  const isUnsettled = Array.isArray(unsettled) && unsettled.includes(key);
  return isSent || isUnsettled || stored === undefined || unmasks(was, held)
    ? withKnownOnly(held, known, judge, false)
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

/** A document can be declared as text and returned parsed, or the other way round. */
function parser(): (value: unknown) => unknown {
  const documents = new Map<string, unknown>();
  return (value) => {
    if (typeof value !== 'string') return value;
    if (!documents.has(value)) {
      const document = parsedJson(value) ?? parsedYaml(value);
      const isDocument = document !== null && typeof document === 'object';
      documents.set(value, isDocument ? document : value);
    }
    return documents.get(value);
  };
}

/** The values that can stand in one place. Its sets are built once, so a check stays linear. */
class Texts {
  readonly values: readonly unknown[];
  readonly judge: SecretJudge;
  readonly parse: (value: unknown) => unknown;
  /** Whether these come from AWS as they are, with no reference in place of a secret. */
  readonly isPlain: boolean;
  /** The texts with a secret, and whether each of them can be public. */
  readonly holdsSecret: boolean;
  readonly isPublic: boolean;
  readonly hasMasked: boolean;
  readonly hasDocument: boolean;
  private readonly nested = new Map<string, Texts>();
  private spellings: Set<string> | undefined;
  private members: Map<string, unknown[]> | undefined;
  private listed: Texts | undefined;

  constructor(
    values: readonly unknown[],
    judge: SecretJudge,
    parse: (value: unknown) => unknown,
    isPlain = false
  ) {
    this.values = values;
    this.judge = judge;
    this.parse = parse;
    this.isPlain = isPlain;
    const secret = values.filter((value) => typeof value === 'string' && hasSecretText(value));
    this.holdsSecret = secret.length > 0;
    this.isPublic =
      this.holdsSecret && !secret.some((value) => hasMask(value) || holdsSecret(value, judge));
    this.hasMasked = values.includes(SECRET_MASK);
    this.hasDocument = values.some((value) => value !== null && typeof value === 'object');
  }

  /** In a list each value is one of all items; `list` is the list itself, for its order. */
  get list(): readonly unknown[] {
    return this.values.map(this.parse).find(Array.isArray) ?? [];
  }

  get items(): Texts {
    return (this.listed ??= this.of(this.values.map(this.parse).filter(Array.isArray).flat()));
  }

  member(key: string): Texts {
    if (this.members === undefined) {
      this.members = new Map();
      for (const bag of this.values.map(this.parse).filter(isPlainObject)) {
        for (const [name, value] of Object.entries(bag)) {
          const values = this.members.get(name);
          if (values === undefined) this.members.set(name, [value]);
          else values.push(value);
        }
      }
    }
    let member = this.nested.get(key);
    if (member === undefined) {
      this.nested.set(key, (member = this.of(this.members.get(key) ?? [])));
    }
    return member;
  }

  of(values: readonly unknown[]): Texts {
    return new Texts(values, this.judge, this.parse, this.isPlain);
  }

  has(text: unknown): boolean {
    this.spellings ??= new Set(
      this.values.filter((value) => typeof value !== 'object').map((value) => this.spelled(value))
    );
    return (
      this.spellings.has(this.spelled(text)) ||
      (typeof text === 'string' &&
        text.includes(SECRET_MASK) &&
        this.values.some((value) => isStarred(text, value)))
    );
  }

  /** One spelling for each secret, and the value for each public reference. */
  private spelled(value: unknown): string {
    const { secrets } = this.judge;
    const text = String(value);
    return dynamicReferenceTokens(text).reduce((out, token) => {
      const plaintext = resolvedPlaintextOf(secrets, token);
      const first = plaintext === undefined ? undefined : secrets.get(plaintext);
      const shown = this.isPlain ? plaintext : first;
      return out.replace(token, () => provenPublicValue(secrets, token) ?? shown ?? token);
    }, text);
  }
}

interface Known {
  /** What the template declares there. */
  readonly own: Texts;
  readonly other: Texts;
  /** Where a mask stands for any text. */
  readonly open?: Texts;
  /** For a value of the earlier baseline. */
  readonly isStored?: boolean;
  readonly isDerived?: boolean;
}

const below = (known: Known, step: (texts: Texts) => Texts): Known => ({
  ...known,
  own: step(known.own),
  other: step(known.other),
  ...(known.open && { open: step(known.open) }),
});

/** Whether each text of `held` is known, under the same member or in the same list. */
function isKnown(held: unknown, known: Known): boolean {
  if (held === undefined || held === null || held === SECRET_MASK) return true;
  const { own, other, open } = known;
  if (open?.hasMasked === true) return true;
  if (Array.isArray(held)) {
    const items = below(known, (texts) => texts.items);
    return held.every((item) => isKnown(item, items));
  }
  if (isPlainObject(held)) {
    return Object.entries(held).every(([key, value]) =>
      isKnown(
        value,
        below(known, (texts) => texts.member(key))
      )
    );
  }
  if (own.has(held)) return true;
  if (known.isStored === true) {
    if (known.isDerived === true && hasSecretText(held)) return true;
    // Where the reference can be public, state can hold a value `drift --accept` took.
    if (own.isPublic) return true;
  }
  // In the place of a secret, or in a list with one, any other text can be its earlier value.
  if (!own.holdsSecret && other.has(held)) return true;
  if (!own.hasDocument && !other.hasDocument) return false;
  const document = own.parse(held);
  return typeof document === 'object' && isKnown(document, known);
}

/**
 * `held` with the reference or a mask for each text that is not known. `isTrusted` is for a value
 * that can hold nothing of before a rotation beside its secrets: only a lost secret is replaced.
 */
function withKnownOnly(
  held: unknown,
  known: Known,
  judge: SecretJudge,
  isTrusted: boolean
): unknown {
  if (isKnown(held, known)) return held;
  const { own } = known;
  const source = own.values[0];
  if (isPlainObject(held)) {
    const entries = Object.entries(held).map(([key, value]) => [
      key,
      withKnownOnly(
        value,
        below(known, (texts) => texts.member(key)),
        judge,
        isTrusted
      ),
    ]);
    return entries.some(([key, value]) => value !== held[key as string])
      ? Object.fromEntries(entries)
      : held;
  }
  if (isTrusted && !lacksTokensOf(held, source, judge)) return held;
  if (!Array.isArray(held)) {
    return typeof source === 'string' && holdsSecret(source, judge) ? source : SECRET_MASK;
  }
  const items = below(known, (texts) => texts.items);
  const inPlace = (i: number): Known => below(known, (texts) => texts.of([texts.list[i]]));
  const moved = held.filter((item, i) => !isKnown(item, inPlace(i)));
  // With every other item in its own place, the one left stands in its own place too.
  const isOneLeft = moved.length === 1 && held.length === own.list.length;
  return held.map((item, i) => {
    if (isKnown(item, items)) return item as unknown;
    return isOneLeft ? withKnownOnly(item, inPlace(i), judge, isTrusted) : SECRET_MASK;
  });
}

const hasMask = (value: unknown): boolean => maskPaths(value).length > 0;

function maskPaths(value: unknown, path: Path = []): Path[] {
  if (typeof value === 'string') return mentionsMask(value) ? [path] : [];
  if (Array.isArray(value)) return value.flatMap((item, i) => maskPaths(item, [...path, i]));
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
