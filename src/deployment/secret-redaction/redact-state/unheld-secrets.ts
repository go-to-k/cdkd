import { isTagListKey } from '../../../utils/tag-list-key.js';
import { type RecordedSecretValues, SECRET_MASK, resolvedPlaintextOf } from '../pairs.js';
import { isPlainObject } from '../rules.js';
import { mentionsMask, opensDynamicReferenceTo } from '../recorded-secrecy.js';
import { isRecordedSecretExpression, provenPublicValue } from '../mask-only.js';
import { secretReferenceTest, type SecretReferenceTest } from '../off-template-echo/pairing.js';
import { RENDERED_DEFINITION_KEYS } from '../redact-path/definition.js';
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
  readonly observedMaskedLeaves?: unknown;
  readonly unsettledProperties?: unknown;
}

interface UnheldSecretEvidence {
  /** Whether this run made the resource: no value of before a rotation is in it. */
  readonly isCreated?: boolean;
  readonly earlier?: EarlierRecord | undefined;
}

/**
 * Rewrites the baseline of `record`, which this run read from AWS and the caller owns and has
 * redacted: the masks of the read say what an earlier value may not show.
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
  // The list is for what AWS holds in a property the template does not set, and passes a drift run.
  // Any other mask placed here stays off it, so that drift says cdkd was not certain.
  const isUnset = ([key]: Path): boolean =>
    !RENDERED_DEFINITION_KEYS.has(String(key)) && at(properties, String(key)) === undefined;
  const listed = [
    ...[record, evidence.earlier ?? {}].flatMap((from) => observedMaskedLeavesOf(from) ?? []),
    ...maskPaths(observed).filter(isUnset),
  ];
  const leaves = new Map(
    listed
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
      next = SECRET_MASK;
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
  { isCreated = false, earlier }: UnheldSecretEvidence
): unknown {
  if (held === SECRET_MASK) return held;
  const judge: SecretJudge = {
    secrets,
    isSecret: secretReferenceTest((token) => provenPublicValue(secrets, token)),
  };
  const source = at(properties, key);
  const before = at(earlier?.properties, key);
  const stored = at(earlier?.observedProperties, key);
  if (![source, before, stored].some((value) => hasMask(value) || holdsSecret(value, judge))) {
    return held;
  }
  const parse = parser();
  const template = new Texts([source], judge, parse);
  if (isCreated) {
    if (!lacksTokensOf(held, source, judge)) return held;
    return withKnownOnly(held, { own: template, other: template.of([]) }, judge, true, key);
  }
  if (deepEqualJsonValue(held, source)) return held;
  // The secret can come from another property, as in a definition with its substitutions.
  const isDerived = ![source, before].some(hasSecretText);
  const was = settledStored(stored, before ?? source, secrets, parse, key);
  const known: Known = {
    own: template,
    other: new Texts([was], judge, parse),
    // A mask of the earlier baseline stands for what only that read was not certain of.
    ...(isDerived && { open: new Texts([stored], judge, parse) }),
  };
  const isSent = earlier !== undefined && isChanged(key, earlier.properties, properties, isDerived);
  if (isSent && holdsSecretsOf(held, source ?? before, judge)) {
    const [now, then] = RENDERED_DEFINITION_KEYS.has(key)
      ? [rendered(source, properties), rendered(before, earlier.properties)]
      : [source, before];
    return withoutDropped(held, new Dropped([now], [then], judge, parse), key);
  }
  if (isKnown(held, known) && (isSent || !lacksTokensOf(held, was, judge))) return held;
  const unsettled = earlier?.unsettledProperties;
  const isUnsettled = Array.isArray(unsettled) && unsettled.includes(key);
  return isSent || isUnsettled || stored === undefined || unmasks(was, held, key)
    ? withKnownOnly(
        held,
        { ...known, declared: template.of(textsIn(source, parse)) },
        judge,
        false,
        key
      )
    : structuredClone(was);
}

/**
 * An older cdkd can have stored the other value of a secret. In the place of a secret, or in a list
 * with one, whose items can have moved, only the template's own text stays. Any other member does.
 */
function settledStored(
  stored: unknown,
  source: unknown,
  secrets: RecordedSecretValues,
  parse: (value: unknown) => unknown,
  name: string
): unknown {
  // State can hold what `drift --accept` took where nothing says that an `ssm` parameter is secret.
  const judge: SecretJudge = {
    secrets,
    isSecret: (token) =>
      !opensDynamicReferenceTo(token, 'ssm') ||
      isRecordedSecretExpression(token) ||
      (resolvedPlaintextOf(secrets, token) !== undefined &&
        provenPublicValue(secrets, token) === undefined),
  };
  const settled = (held: unknown, from: unknown, key?: string): unknown => {
    if (held === undefined || held === SECRET_MASK) return held;
    if (!hasMask(from) && !holdsSecret(from, judge)) return held;
    const own = new Texts([from], judge, parse, true);
    if (own.hasAlone(held)) return held;
    const [was, declared] = [parse(held), parse(from)];
    const [tags, declaredTags] = [tagsIn(was, key), tagsIn(declared, key)];
    if (tags && declaredTags) {
      const items = [...tags].map(([tag, item]) =>
        declaredTags.has(tag) || own.items.member('Value').has(item['Value'])
          ? settled(item, declaredTags.get(tag))
          : { ...item, Value: SECRET_MASK }
      );
      return items.every((item, i) => item === (was as unknown[])[i]) ? held : items;
    }
    if (Array.isArray(was) && Array.isArray(declared)) {
      if (isKnown(was, { own, other: own.of([]) })) return held;
      if (was.length !== declared.length) return SECRET_MASK;
      const items = was.map((item, i): unknown =>
        isNested(item) && isNested(declared[i]) ? settled(item, declared[i]) : item
      );
      const isInPlace = was.every((item, i) =>
        isNested(item) && isNested(declared[i])
          ? isSameBesideTags(item, items[i])
          : own.of([declared[i]]).has(item)
      );
      if (!isInPlace) return SECRET_MASK;
      return items.every((item, i) => item === was[i]) ? held : items;
    }
    // A template text that is all mask says nothing of the document AWS returns.
    if (from === SECRET_MASK && isNested(held)) return held;
    if (isPlainObject(was) && isPlainObject(declared)) {
      const entries = Object.entries(was).map(([key, value]) => [
        key,
        settled(value, at(declared, key), key),
      ]);
      if (entries.every(([key, value]) => value === was[key as string])) return held;
      if (isNested(held)) return Object.fromEntries(entries);
    }
    // Beside the reference another text can be AWS's own spelling: the template's would be drift.
    return typeof from === 'string' && !holdsSecretsOf(held, from, judge) ? from : SECRET_MASK;
  };
  return settled(stored, source, name);
}

function textsIn(value: unknown, parse: (value: unknown) => unknown): unknown[] {
  const document = parse(value);
  return isNested(document)
    ? [value, ...Object.values(document).flatMap((item: unknown) => textsIn(item, parse))]
    : [value];
}

const isListOfOne = (value: unknown): value is [unknown] =>
  Array.isArray(value) && value.length === 1;

/** Tags by their key, as their order says nothing. A key with a secret or a mask names no tag. */
function tagsIn(value: unknown, name: string | undefined): Map<string, Bag> | undefined {
  if (name === undefined || !isTagListKey(name) || !Array.isArray(value)) return undefined;
  const tags = new Map<string, Bag>();
  for (const item of value) {
    if (!isPlainObject(item) || typeof item['Key'] !== 'string') return undefined;
    if (!Object.hasOwn(item, 'Value')) return undefined;
    if (hasSecretText(item['Key']) || tags.has(item['Key'])) return undefined;
    tags.set(item['Key'], item);
  }
  return tags;
}

/** Whether `next`, which shares with `value` what it leaves alone, differs in lists of tags only. */
function isSameBesideTags(value: unknown, next: unknown, name?: string): boolean {
  if (value === next) return true;
  if (tagsIn(value, name) && tagsIn(next, name)) return true;
  if (!isNested(value) || !isNested(next)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === Object.keys(next).length &&
    keys.every((key) => isSameBesideTags((value as Bag)[key], (next as Bag)[key], key))
  );
}

const isNested = (value: unknown): value is object => value !== null && typeof value === 'object';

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

/** A reference without quotes would read as a mapping of its own. */
function documentOf(text: string): unknown {
  const tokens = dynamicReferenceTokens(text);
  const quoted = tokens.reduce((out, token, i) => out.replace(token, () => `cdkd-ref-${i}-`), text);
  const document = parsedJson(quoted) ?? parsedYaml(quoted);
  if (tokens.length === 0 || document === null || typeof document !== 'object') return document;
  const restored = JSON.stringify(document).replace(/cdkd-ref-(\d+)-/g, (name, i) =>
    JSON.stringify(tokens[Number(i)] ?? name).slice(1, -1)
  );
  return JSON.parse(restored) as unknown;
}

/** A document can be declared as text and returned parsed, or the other way round. */
function parser(): (value: unknown) => unknown {
  const documents = new Map<string, unknown>();
  return (value) => {
    if (typeof value !== 'string') return value;
    if (!documents.has(value)) {
      const document = documentOf(value);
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
  /** Whether a text that differs only in white space is the same one, as AWS spells it. */
  readonly isLoose: boolean;
  readonly holdsSecret: boolean;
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
    isLoose = false
  ) {
    this.values = values;
    this.judge = judge;
    this.parse = parse;
    this.isLoose = isLoose;
    this.holdsSecret = values.some((value) => typeof value === 'string' && hasSecretText(value));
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
    return new Texts(values, this.judge, this.parse, this.isLoose);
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

  /** AWS can return a list of one item as the item, or the other way round. */
  hasAlone(value: unknown): boolean {
    const isInList = this.values.length === 1 && isListOfOne(this.values[0]);
    const text = isListOfOne(value) ? value[0] : value;
    return !isNested(text) && (isInList ? this.items : this).has(text);
  }

  /** One spelling for each secret, and the value for each public reference. */
  private spelled(value: unknown): string {
    const { secrets } = this.judge;
    const text = this.isLoose ? String(value).replace(/\s+/g, ' ').trim() : String(value);
    return dynamicReferenceTokens(text).reduce((out, token) => {
      const plaintext = resolvedPlaintextOf(secrets, token);
      const first = plaintext === undefined ? undefined : secrets.get(plaintext);
      return out.replace(token, () => provenPublicValue(secrets, token) ?? first ?? token);
    }, text);
  }
}

interface Known {
  /** What the template declares there. */
  readonly own: Texts;
  readonly other: Texts;
  /** Where a mask stands for any text. */
  readonly open?: Texts;
  /** The texts the template declares anywhere in the property. */
  readonly declared?: Texts;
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
  if (open?.hasMasked === true || own.hasAlone(held)) return true;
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
  // A reference here stands for what this run resolved, so a declared text that AWS returns once
  // more, where the template has nothing, holds no earlier value.
  if (
    own.values.length === 0 &&
    known.declared !== undefined &&
    dynamicReferenceTokens(String(held)).length > 0 &&
    known.declared.has(held)
  ) {
    return true;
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
  isTrusted: boolean,
  name?: string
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
        isTrusted,
        key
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
  const declaredTags = tagsIn(own.list, name);
  if (declaredTags && tagsIn(held, name)) {
    return (held as Bag[]).map((tag) => {
      const under = below(known, (texts) =>
        texts.of([tagsIn(texts.list, name)?.get(tag['Key'] as string)])
      );
      const entries = Object.entries(tag).map(([key, value]) => [
        key,
        key === 'Key'
          ? value
          : withKnownOnly(
              value,
              below(under, (texts) => texts.member(key)),
              judge,
              isTrusted
            ),
      ]);
      return Object.fromEntries(entries) as unknown;
    });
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

/** A definition as AWS returns it: with the values of its substitutions. */
function rendered(definition: unknown, properties: unknown): unknown {
  const values = at(properties, 'DefinitionSubstitutions');
  if (typeof definition === 'string') {
    return definition.replace(/\$\{([^}]+)\}/g, (text, name: string) => {
      const value = at(values, name);
      return value === undefined || isNested(value) ? text : String(value);
    });
  }
  if (Array.isArray(definition)) return definition.map((item) => rendered(item, properties));
  if (!isPlainObject(definition)) return definition;
  return Object.fromEntries(
    Object.entries(definition).map(([key, value]) => [key, rendered(value, properties)])
  );
}

/** The places where the earlier record holds a secret that the template no longer has there. */
class Dropped {
  readonly own: Texts;
  readonly before: readonly unknown[];
  readonly judge: SecretJudge;
  readonly parse: (value: unknown) => unknown;
  readonly hasSecret: boolean;
  /** Whether one of the secrets was a text here, and whether one was below. */
  readonly isHere: boolean;
  readonly isBelow: boolean;
  /** With this many references in it, a text holds no other secret. */
  readonly references: number;
  private readonly nested = new Map<string, Dropped>();

  constructor(
    source: readonly unknown[],
    before: readonly unknown[],
    judge: SecretJudge,
    parse: (value: unknown) => unknown
  ) {
    this.before = before;
    this.judge = judge;
    this.parse = parse;
    this.own = new Texts(source, judge, parse, true);
    this.hasSecret = before.some(hasSecretText);
    const texts = this.hasSecret
      ? before.filter((value) => hasSecretText(value) && !isNested(parse(value)))
      : [];
    this.isHere = texts.some((text) => !this.own.has(text));
    this.isBelow = this.hasSecret && before.some((v) => isNested(parse(v)) && hasSecretText(v));
    this.references = texts.some(hasMask)
      ? Infinity
      : texts.reduce<number>((most, text) => Math.max(most, this.referencesIn(text)), 0);
  }

  referencesIn(value: unknown): number {
    return dynamicReferenceTokens(String(value)).filter(this.judge.isSecret).length;
  }

  step(name: string, of: (values: readonly unknown[]) => readonly unknown[]): Dropped {
    let next = this.nested.get(name);
    if (next === undefined) {
      const { judge, parse } = this;
      const [source, before] = [this.own.values, this.before].map((v) => of(v.map(parse)));
      this.nested.set(name, (next = new Dropped(source!, before!, judge, parse)));
    }
    return next;
  }
}

/** AWS returns the value of a public reference, and a baseline holds what AWS returns. */
function withPublicValues(value: unknown, secrets: RecordedSecretValues): unknown {
  if (Array.isArray(value)) return value.map((item) => withPublicValues(item, secrets));
  if (typeof value !== 'string') return value;
  return dynamicReferenceTokens(value).reduce(
    (text, token) => text.replace(token, () => provenPublicValue(secrets, token) ?? token),
    value
  );
}

/**
 * A read right after the write can still hold the secret the template dropped, and this run does
 * not know its value. In its place only the template's text is stored, as the write sent that.
 */
function withoutDropped(held: unknown, dropped: Dropped, name?: string, isPlace = true): unknown {
  const { own, judge } = dropped;
  if (!dropped.hasSecret || held === null || held === SECRET_MASK || own.hasAlone(held)) {
    return held;
  }
  const now = own.parse(held);
  const [sent] = own.values;
  const settled = (): unknown =>
    isPlace && sent !== undefined ? withPublicValues(sent, judge.secrets) : SECRET_MASK;
  if (dropped.isHere) {
    if (!isNested(held) && dropped.referencesIn(held) >= dropped.references) return held;
    return isNested(now)
      ? withKnownOnly(held, { own, other: own.of([]) }, judge, false, name)
      : settled();
  }
  if (!isNested(now)) return dropped.isBelow ? settled() : held;
  if (Array.isArray(now)) {
    const isTags = [now, ...own.values, ...dropped.before].every(
      (list) => list === undefined || tagsIn(own.parse(list), name) !== undefined
    );
    const itemsOf = (tag?: string) => (lists: readonly unknown[]) =>
      lists
        .filter(Array.isArray)
        .flat()
        .filter((item: unknown) => tag === undefined || at(item, 'Key') === tag);
    const next = now.map((item: unknown) => {
      const tag = isTags ? (at(item, 'Key') as string) : undefined;
      return withoutDropped(
        item,
        dropped.step(`item ${tag ?? ''}`, itemsOf(tag)),
        undefined,
        isPlace && isTags
      );
    });
    if (next.every((item, i) => item === now[i])) return held;
    // The template's items beside a mask say nothing of which one the mask stands for.
    if (Array.isArray(sent) && !sent.some(isNested)) return settled();
    return isNested(held) ? next : settled();
  }
  const entries = Object.entries(now).map(([key, value]): [string, unknown] => [
    key,
    withoutDropped(
      value,
      dropped.step(`member ${key}`, (bags) =>
        bags
          .filter((bag) => isPlainObject(bag) && Object.hasOwn(bag, key))
          .map((bag) => at(bag, key))
      ),
      key,
      isPlace
    ),
  ]);
  if (entries.every(([key, value]) => value === (now as Bag)[key])) return held;
  return isNested(held) ? Object.fromEntries(entries) : settled();
}

const hasMask = (value: unknown): boolean => maskPaths(value).length > 0;

function maskPaths(value: unknown, path: Path = []): Path[] {
  if (typeof value === 'string') return mentionsMask(value) ? [path] : [];
  if (Array.isArray(value)) return value.flatMap((item, i) => maskPaths(item, [...path, i]));
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => maskPaths(item, [...path, key]));
}

/** An older cdkd can have stored in clear what the read has masked. */
function unmasks(was: unknown, held: unknown, name?: string): boolean {
  if (typeof held === 'string') {
    return hasMask(held) && was !== undefined && !hasSecretText(was);
  }
  if (!isNested(held)) return false;
  const [before, tags] = [tagsIn(was, name), tagsIn(held, name)];
  if (before && tags) return [...tags].some(([tag, item]) => unmasks(before.get(tag), item));
  return Object.entries(held).some(([key, value]) =>
    unmasks(isNested(was) && Object.hasOwn(was, key) ? (was as Bag)[key] : undefined, value, key)
  );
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
