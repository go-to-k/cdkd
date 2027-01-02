import { SECRET_MASK } from './pairs.js';
import { isMaskLeaf } from './recorded-secrecy.js';
import { RENDERED_DEFINITION_KEYS } from './redact-path/definition.js';
import { hasPlainPrototype } from './redact-path/json-equality.js';
import { dynamicReferenceSpans } from './redact-path/reference-tokens.js';
import {
  MARK,
  MARKS,
  type Bag,
  type Span,
  type MarkedDefinition,
  partsBetween,
  spansOfRecorded,
  holdsSecret,
  holdsSecretAnywhere,
  filledText,
  parsedJson,
  render,
  hasSameShape,
  isAddedList,
  fits,
} from './rendered-definition/marked-text.js';
import {
  hasOnlyPlacesOf,
  type Path,
  type SecretPlace,
  childAt,
  valueAt,
  eachText,
  type MayShowASecret,
  strayTextTest,
  placesOfMarked,
  type Placing,
  placed,
} from './rendered-definition/places.js';
import { isPlainObject } from './rules.js';
import { keptJoinParts } from './resolver-outcomes.js';
import { createHash } from 'node:crypto';
export type { MayShowASecret } from './rendered-definition/places.js';

/**
 * A service that takes a definition as text reads it back rendered and under another key, so no
 * path of the template names where its secrets stand.
 */

export interface DefinitionEvidence {
  readonly isSecretReference: (token: string) => boolean;
  /** The properties as sent, and the template they were resolved from. */
  readonly sent?: Bag | undefined;
  readonly source?: Bag | undefined;
  /** What AWS returned, before any walk masked it. */
  readonly readback?: Bag | undefined;
  /** Every plaintext, or part of one, this resource's resolution handled. */
  readonly secretTexts?: readonly string[] | undefined;
  /** The record's `provenDefinitionHash`. */
  readonly proof?: string | undefined;
  /** Whether the bag is the snapshot of a record, with no read behind it. */
  readonly isStored?: boolean | undefined;
  /** Whether the readback is a live one that no write of the record made. */
  readonly isEditable?: boolean | undefined;
}

function declaredBodyKey(properties: Bag): 'DefinitionString' | 'Definition' | undefined {
  if (properties['DefinitionString'] !== undefined) return 'DefinitionString';
  return properties['Definition'] !== undefined ? 'Definition' : undefined;
}

/** Whether the service reads the definition of `properties` back rendered. */
export function isRenderedElsewhere(properties: Bag): boolean {
  return (
    properties['DefinitionString'] !== undefined ||
    properties['DefinitionSubstitutions'] !== undefined
  );
}

interface Around {
  readonly literals: string[];
  /** For each part between two literals, whether it is one value taken as it is. */
  readonly isPlain: boolean[];
}

/** The literal texts an unresolved `Fn::Join` or `Fn::Sub` puts around its other parts. */
function literalsAround(source: unknown): Around | undefined {
  if (!isPlainObject(source)) return undefined;
  const literals = [''];
  const isPlain: boolean[] = [];
  const add = (text: string): void => {
    literals[literals.length - 1] += text;
  };
  const open = (plain: boolean): void => {
    // Nothing tells where one of two adjacent parts ends.
    if (literals.length > 1 && literals.at(-1) === '') isPlain[isPlain.length - 1] &&= plain;
    else {
      literals.push('');
      isPlain.push(plain);
    }
  };
  const isPlainSource = (value: unknown): boolean =>
    typeof value === 'string' ||
    (isPlainObject(value) && (Object.hasOwn(value, 'Ref') || Object.hasOwn(value, 'Fn::GetAtt')));
  const addWithReferences = (text: string): void => {
    let at = 0;
    for (const { start, end } of dynamicReferenceSpans(text)) {
      add(text.slice(at, start));
      open(true);
      at = end;
    }
    add(text.slice(at));
  };
  const join = source['Fn::Join'];
  if (Array.isArray(join) && typeof join[0] === 'string' && Array.isArray(join[1])) {
    for (const [i, part] of keptJoinParts(undefined, join[1] as unknown[]).entries()) {
      if (i > 0) add(join[0]);
      if (typeof part === 'string') addWithReferences(part);
      else open(isPlainSource(part));
    }
    return { literals, isPlain };
  }
  const sub = source['Fn::Sub'];
  const [template, values]: unknown[] = Array.isArray(sub) ? sub : [sub];
  if (typeof template !== 'string') return undefined;
  const variable = /\$\{(?!!)([^}]*)\}/g;
  let at = 0;
  for (const match of template.matchAll(variable)) {
    addWithReferences(template.slice(at, match.index).replaceAll('${!', '${'));
    const name = match[1]!;
    open(!isPlainObject(values) || !Object.hasOwn(values, name) || isPlainSource(values[name]));
    at = match.index + match[0].length;
  }
  addWithReferences(template.slice(at).replaceAll('${!', '${'));
  return { literals, isPlain };
}

/** Each part of `body` that the unresolved `source` does not spell; undefined when unknown. */
export function filledSpansOf(body: string, source: unknown): Span[] | undefined {
  const around = literalsAround(source);
  return (
    around && partsBetween(body, around.literals)?.map((part) => ({ ...part, text: undefined }))
  );
}

/** Undefined when nothing tells where the secret stands; empty when it is an empty text. */
function spansOfSent(body: string, source: unknown, texts: readonly string[]): Span[] | undefined {
  const held = texts.filter((text) => text !== '' && body.includes(text));
  const around = literalsAround(source);
  const parts = (around && partsBetween(body, around.literals)) ?? [];
  const secretParts = parts.filter(({ start, end }) =>
    held.some((text) => body.slice(start, end).includes(text))
  );
  if (secretParts.length > 0) return secretParts.map((part) => ({ ...part, text: undefined }));
  if (held.length === 0) {
    const isEmpty = (part: { start: number; end: number }): boolean => part.start === part.end;
    return parts.some(isEmpty) && parts.every((part, i) => isEmpty(part) || around!.isPlain[i])
      ? []
      : undefined;
  }
  // Of two values at one place the longer counts.
  const places = held.map((text) => ({ text, at: body.indexOf(text) }));
  const spans: Span[] = [];
  for (let from = 0; ; from = spans.at(-1)!.end) {
    for (const place of places) {
      if (place.at !== -1 && place.at < from) place.at = body.indexOf(place.text, from);
    }
    const [next] = places
      .filter(({ at }) => at !== -1)
      .sort((a, b) => a.at - b.at || b.text.length - a.text.length);
    if (!next) return spans;
    spans.push({ start: next.at, end: next.at + next.text.length, text: undefined });
  }
}

/** Whether `sent` holds each secret itself, and not what the record spells for it. */
function isSentInFull(
  properties: Bag,
  sent: Bag | undefined,
  isSecretReference: (token: string) => boolean
): sent is Bag {
  const isResolved = (recorded: unknown, raw: unknown): boolean => {
    if (typeof recorded === 'string') {
      return recorded !== raw || !holdsSecret(recorded, isSecretReference);
    }
    if (Array.isArray(recorded)) {
      return recorded.every((item, i) => isResolved(item, Array.isArray(raw) ? raw[i] : undefined));
    }
    return (
      !isPlainObject(recorded) ||
      Object.entries(recorded).every(([key, child]) =>
        isResolved(child, isPlainObject(raw) ? raw[key] : undefined)
      )
    );
  };
  return (
    sent !== undefined &&
    ['DefinitionString', 'Definition', 'DefinitionSubstitutions'].every(
      (key) => properties[key] === undefined || isResolved(properties[key], sent[key])
    )
  );
}

/** The definition the service makes of `sent`; undefined when that is no JSON. */
function definitionOf(sent: Bag): unknown {
  const declared = sent[declaredBodyKey(sent) ?? 'Definition'];
  const body = typeof declared === 'string' ? declared : (JSON.stringify(declared) ?? '');
  return parsedJson(
    body.replace(
      /\$\{([^{}]+)\}/g,
      (token, name: string) => filledText(sent['DefinitionSubstitutions'], name) ?? token
    )
  );
}

const ENDS_A_STRING = /["\\]/;

/** Whether a value may end the text it stands in, so that the service reads its rest elsewhere. */
function breaksOut(
  marked: MarkedDefinition,
  sent: Bag,
  secretTexts: readonly string[] | undefined
): boolean {
  const substitutions = sent['DefinitionSubstitutions'];
  const filling = isPlainObject(substitutions) ? Object.values(substitutions).map(String) : [];
  if (
    secretTexts !== undefined &&
    marked.secrets.every(({ inString }) => inString) &&
    ![...secretTexts, ...filling].some((text) => ENDS_A_STRING.test(text))
  ) {
    return false;
  }
  return !hasSameShape(marked.parsed, definitionOf(sent));
}

/** `unplaced`: the body holds a secret at a place nothing tells. */
function markedDefinitionOf(
  properties: Bag,
  evidence: DefinitionEvidence
): MarkedDefinition | 'unplaced' | undefined {
  const key = declaredBodyKey(properties);
  if (key === undefined) {
    return holdsSecretAnywhere(properties['DefinitionSubstitutions'], evidence.isSecretReference)
      ? 'unplaced'
      : undefined;
  }
  const { isSecretReference, sent, source, secretTexts = [] } = evidence;
  const declared = properties[key];
  let body: string;
  let spans: Span[];
  if (isMaskLeaf(declared)) {
    const raw = sent?.[key];
    if (typeof raw !== 'string' || isMaskLeaf(raw)) return 'unplaced';
    body = raw;
    const found = spansOfSent(raw, source?.[key], secretTexts);
    if (found === undefined) return 'unplaced';
    spans = found;
  } else {
    if (typeof declared !== 'string' && (declared === null || typeof declared !== 'object')) {
      return undefined;
    }
    body = typeof declared === 'string' ? declared : JSON.stringify(declared);
    spans = spansOfRecorded(body, isSecretReference);
  }
  if (body.includes(MARK)) return 'unplaced';
  const marked = render(
    body,
    spans,
    properties['DefinitionSubstitutions'],
    isSecretReference,
    (name) => filledText(sent?.['DefinitionSubstitutions'], name) === ''
  );
  return marked.secrets.length > 0 ? marked : undefined;
}

/**
 * Tells which changes of a definition may show a secret that stands at another place than the
 * record's; undefined when the record places none in `key`.
 *
 * `baseline` is what drift compares, `resolved` the same with its references resolved.
 */
export function strayDefinitionTextTest(
  key: string,
  record: { readonly properties: Bag; readonly isObserved: boolean },
  baseline: Bag,
  resolved: { readonly baseline: Bag; readonly properties: Bag },
  live: Bag,
  isSecretReference: (token: string) => boolean
): MayShowASecret | undefined {
  if (live[key] === null || typeof live[key] !== 'object') return undefined;
  const { properties, isObserved } = record;
  const rendered = isRenderedElsewhere(properties)
    ? markedDefinitionOf(properties, { isSecretReference })
    : undefined;
  const byTemplate =
    typeof rendered === 'object' && rendered.parsed !== undefined
      ? placesOfMarked(rendered, definitionOf(resolved.properties))
      : undefined;
  if (!isObserved && byTemplate !== undefined) {
    return strayTextTest(byTemplate.places, (text) => byTemplate.texts.has(text), live[key]);
  }
  const held = baseline[key];
  if (held === null || typeof held !== 'object') return undefined;
  const texts = new Set<string>();
  const places: SecretPlace[] = [];
  const idOf = (path: Path): string => JSON.stringify(path);
  const templatePlaces = new Map(byTemplate?.places.map((place) => [idOf(place.path), place]));
  eachText(held, (text, path, isKey) => {
    const place = isKey ? undefined : templatePlaces.get(idOf(path));
    if (isKey || (place === undefined && !holdsSecret(text, isSecretReference))) {
      texts.add(text);
      return;
    }
    const spans = spansOfRecorded(text, isSecretReference);
    const literals = [0, ...spans.map(({ end }) => end)].map((from, i) =>
      text.slice(from, spans[i]?.start)
    );
    places.push({
      path,
      literals,
      expected: valueAt(resolved.baseline[key], path),
      ...place,
    });
  });
  if (places.length === 0) return undefined;
  return strayTextTest(places, (text) => texts.has(text), live[key]);
}

/** Whether `text`, outside quotes, may stand for more than one JSON value. */
function mayFillALeafAndMore(text: string): boolean {
  return (
    /[,:[\]{}]/.test(text) && /^[\s\d.eE+,:[\]{}-]*$/.test(text.replaceAll(/true|false|null/g, ''))
  );
}

/** Whether digits of a secret may stand in `value`, which JSON spells in its own way. */
function mayHoldDigitsOf(value: number, texts: readonly string[]): boolean {
  return texts.some(
    (text) =>
      /^[-+.eE\d]+$/.test(text) &&
      (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || String(value).includes(text))
  );
}

/**
 * What was sent for each substitution the record does not spell as sent, also as JSON decodes it;
 * undefined when one may end the text it stands in.
 */
function sentSecretsOf(properties: Bag, sent: Bag): string[] | undefined {
  const recorded = properties['DefinitionSubstitutions'];
  const raw = sent['DefinitionSubstitutions'];
  if (!isPlainObject(raw)) return undefined;
  const texts: string[] = [];
  for (const [name, value] of Object.entries(raw)) {
    if (isPlainObject(recorded) && recorded[name] === value) continue;
    const text = String(value);
    if (text === '') continue;
    const inString = parsedJson(`"${text}"`);
    if (typeof inString !== 'string' || mayFillALeafAndMore(text)) return undefined;
    const alone = parsedJson(text);
    texts.push(text, inString, ...(alone === undefined ? [] : [String(alone)]));
  }
  return texts;
}

/** Whether YAML reads `text` as itself wherever it stands: no syntax, no number, no `true`. */
function isKeptByYaml(text: string): boolean {
  return /^[\w+/=.-]{8,}$/.test(text) && /[g-nq-wyz]/i.test(text);
}

/** Whether a definition held as text may show a secret that filled one of its placeholders. */
function mayShowFilledSecret(held: string, properties: Bag, sent: Bag): boolean {
  const recorded = properties['DefinitionSubstitutions'];
  const raw = sent['DefinitionSubstitutions'];
  if (!isPlainObject(raw)) return true;
  const decoded = JSON.stringify(parsedJson(held)) ?? '';
  return Object.entries(raw).some(([name, value]) => {
    const text = String(value);
    if (text === '' || (isPlainObject(recorded) && recorded[name] === value)) return false;
    // The service may have read the body as YAML, which spells other texts anew.
    return !isKeptByYaml(text) || held.includes(text) || decoded.includes(text);
  });
}

function maskLeavesHolding(value: unknown, texts: readonly string[]): unknown {
  const holds = (text: string): boolean => texts.some((secret) => text.includes(secret));
  if (typeof value === 'string') return holds(value) ? SECRET_MASK : value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return texts.includes(String(value)) ||
      (typeof value === 'number' && mayHoldDigitsOf(value, texts))
      ? SECRET_MASK
      : value;
  }
  if (Array.isArray(value)) return value.map((item) => maskLeavesHolding(item, texts));
  if (!isPlainObject(value) || !hasPlainPrototype(value)) return value;
  if (Object.keys(value).some(holds)) return SECRET_MASK;
  const out = Object.create(null) as Bag;
  for (const [key, child] of Object.entries(value)) out[key] = maskLeavesHolding(child, texts);
  return out;
}

/** Whether the service left each placeholder of `marked` as written, as a flow does in an object. */
function isUnfilled(marked: MarkedDefinition, held: unknown): boolean {
  const { places } = placesOfMarked(marked);
  return (
    places.length > 0 &&
    places.every(
      ({ path, harmless: [unfilled] = [] }) =>
        unfilled !== undefined && valueAt(held, path) === unfilled
    )
  );
}

/** Whether `held` may be `marked` as the service renders it. */
function mayBe(marked: unknown, held: unknown): boolean {
  if (typeof marked === 'string' && marked.includes(MARK)) {
    if (isMaskLeaf(held)) return true;
    if (held === null || typeof held !== 'object') return fits(marked, String(held));
    // Outside quotes a value may be any JSON.
    return marked.replace(MARKS, '') === '';
  }
  if (Array.isArray(marked)) {
    return (
      Array.isArray(held) &&
      held.length === marked.length &&
      marked.every((item, i) => mayBe(item, held[i]))
    );
  }
  if (!isPlainObject(marked)) return marked === held;
  if (!isPlainObject(held)) return false;
  if (Object.keys(marked).some((key) => key.includes(MARK))) return true;
  return (
    Object.keys(marked).every((key) => Object.hasOwn(held, key) && mayBe(marked[key], held[key])) &&
    Object.entries(held).every(
      ([key, child]) => Object.hasOwn(marked, key) || isAddedList(key, child)
    )
  );
}

/** As `mayBe`, of a definition held as text, which a service may space in its own way. */
function mayBeText(marked: MarkedDefinition, held: string): boolean {
  if (fits(marked.text, held)) return true;
  const parsed = parsedJson(held);
  return marked.parsed !== undefined && parsed !== undefined && mayBe(marked.parsed, parsed);
}

/**
 * Tells at which paths of a definition AWS holds what no value of its secrets explains, though
 * the snapshot shows only the mask there. Only a snapshot that was the template when it was saved
 * tells: what a service adds, or a value that ends its text, looks like an edit.
 */
export function editedDefinitionTest(
  record: {
    readonly properties: Bag;
    readonly observed: Bag;
    readonly proof?: string | undefined;
  },
  live: Bag,
  isSecretReference: (token: string) => boolean
): (path: Path) => boolean {
  const { properties, observed, proof } = record;
  const marked =
    isRenderedElsewhere(properties) &&
    proof !== undefined &&
    proof === provenDefinitionHashOf(observed, true, properties)
      ? markedDefinitionOf(properties, { isSecretReference })
      : undefined;
  if (typeof marked !== 'object') return () => false;
  return ([key, ...below]) => {
    if (key === undefined || !RENDERED_DEFINITION_KEYS.has(String(key))) return false;
    const held = childAt(live, key);
    if (typeof held === 'string') return !mayBeText(marked, held);
    const [was, now] = [valueAt(marked.parsed, below), valueAt(held, below)];
    return was !== undefined && now !== undefined && !mayBe(was, now);
  };
}

/** Of a definition that holds its masks already, so it tells nothing of a secret. */
export function provenDefinitionHashOf(bag: Bag, isAsSent = false, properties: Bag = {}): string {
  const held = [...RENDERED_DEFINITION_KEYS].map((key) => bag[key] ?? null);
  // Voids the proofs of versions that missed what YAML makes of a secret.
  const isUnplacedText =
    isRenderedElsewhere(properties) &&
    declaredBodyKey(properties) === undefined &&
    held.some((value) => typeof value === 'string' && !isMaskLeaf(value));
  const tags = [...(isAsSent ? ['as sent'] : []), ...(isUnplacedText ? ['yaml'] : [])];
  return createHash('sha256')
    .update(JSON.stringify([...tags, ...held]))
    .digest('hex');
}

export interface MaskedDefinition {
  readonly bag: Bag;
  /** Whether every secret in it was seen at its place, which a later reader cannot repeat. */
  readonly isProven: boolean;
  /** Whether the service then held what the template renders, and nothing it added. */
  readonly isAsSent: boolean;
  /** Whether each place that shows no mask was seen to hold no secret. */
  readonly isSettled: boolean;
  /** What only this pass masked, from the properties as sent: no later deploy can show it. */
  readonly hidden: Path[];
}

/** The leaves `next` masks and `held` does not. */
export function newlyMasked(held: unknown, next: unknown, path: Path): Path[] {
  if (next === held) return [];
  if (isMaskLeaf(next)) return [path];
  if (Array.isArray(next)) {
    return next.flatMap((item, i) => newlyMasked(childAt(held, i), item, [...path, i]));
  }
  if (!isPlainObject(next)) return [];
  return Object.entries(next).flatMap(([key, child]) =>
    newlyMasked(childAt(held, key), child, [...path, key])
  );
}

/** Masks, or spells as the record does, each secret of a definition the service rendered. */
export function maskRenderedDefinition(
  bag: Bag,
  properties: Bag,
  evidence: DefinitionEvidence
): MaskedDefinition {
  const asIs: MaskedDefinition = {
    bag,
    isProven: false,
    isAsSent: false,
    isSettled: false,
    hidden: [],
  };
  if (!isRenderedElsewhere(properties)) return asIs;
  const keys = [...RENDERED_DEFINITION_KEYS].filter(
    (key) => bag[key] !== undefined && bag[key] !== null && !isMaskLeaf(bag[key])
  );
  const { isSecretReference, sent, secretTexts, proof } = evidence;
  const wasAsSent = proof !== undefined && proof === provenDefinitionHashOf(bag, true, properties);
  const isProvenBefore =
    wasAsSent || (proof !== undefined && proof === provenDefinitionHashOf(bag, false, properties));
  const before = { ...asIs, isProven: isProvenBefore, isAsSent: wasAsSent };
  if (keys.length === 0) return before;
  const key = declaredBodyKey(properties);
  const isReadable =
    !(key !== undefined && isMaskLeaf(properties[key])) &&
    !holdsSecretAnywhere(properties['DefinitionSubstitutions'], isSecretReference) &&
    !(key !== undefined && holdsSecretAnywhere(properties[key], isSecretReference));
  if (isReadable) return { ...asIs, isSettled: sent !== undefined };
  const isSent = isSentInFull(properties, sent, isSecretReference);
  if (!isSent && isProvenBefore) return before;
  const marked = markedDefinitionOf(properties, evidence);
  if (marked === undefined) return { ...asIs, isProven: isSent, isSettled: isSent };
  let out = bag;
  let isProven = isSent;
  let isAsSent = isSent;
  const hidden: Path[] = [];
  for (const definitionKey of keys) {
    const held = bag[definitionKey];
    let next: unknown = SECRET_MASK;
    if (marked === 'unplaced' && typeof held === 'string' && key === undefined && isSent) {
      if (!mayShowFilledSecret(held, properties, sent)) next = held;
    } else if (marked === 'unplaced') {
      const texts = key === undefined && isSent ? sentSecretsOf(properties, sent) : undefined;
      isAsSent = false;
      if (texts === undefined) isProven = false;
      else next = maskLeavesHolding(held, texts);
    } else {
      const body = typeof held === 'string' ? marked.text : marked.parsed;
      const isWithin =
        isSent &&
        (typeof held === 'string' ||
          !breaksOut(marked, sent, secretTexts) ||
          isUnfilled(marked, held));
      isProven &&= isWithin;
      isAsSent &&=
        isWithin &&
        (typeof held === 'string' ? mayBeText(marked, held) : mayBe(marked.parsed, held));
      if (body !== undefined && (isWithin || !isSent)) {
        const placing: Placing = {
          secrets: marked.secrets,
          secretTexts,
          isProven: isWithin,
          isMemberGone: false,
        };
        next = placed(body, held, placing).value;
        if (placing.isMemberGone && !hasOnlyPlacesOf(body, held)) next = SECRET_MASK;
        if (!isWithin && typeof held === 'object' && !isMaskLeaf(next)) {
          const { places, texts } = placesOfMarked(marked);
          const isStray = strayTextTest(places, (text) => texts.has(text), held);
          if (isStray(body, next)) next = SECRET_MASK;
        }
      }
    }
    if (next === held) continue;
    out = { ...out, [definitionKey]: next };
    if (isSent) hidden.push(...newlyMasked(held, next, [definitionKey]));
  }
  return { bag: out, isProven, isAsSent: isProven && isAsSent, isSettled: isSent, hidden };
}

/** Whether a secret of `properties` ends the text it stands in, so that its rest stands anywhere. */
export function definitionSecretBreaksOut(
  properties: Bag,
  resolved: Bag,
  isSecretReference: (token: string) => boolean,
  /** The definitions the service read back, now and before. */
  readbacks: readonly unknown[] = []
): boolean {
  const key = declaredBodyKey(properties);
  if (
    key === undefined ||
    !isRenderedElsewhere(properties) ||
    isMaskLeaf(properties[key]) ||
    ![key, 'DefinitionSubstitutions'].some((name) =>
      holdsSecretAnywhere(properties[name], isSecretReference)
    )
  ) {
    return false;
  }
  const marked = markedDefinitionOf(properties, { isSecretReference });
  const definition = definitionOf(resolved);
  // The service takes no other text, so then it holds something else.
  return (
    typeof marked === 'object' &&
    definition !== undefined &&
    !hasSameShape(marked.parsed, definition) &&
    !readbacks.some((readback) => isUnfilled(marked, readback))
  );
}

/**
 * The paths below `Definition` at which a readback holds the secrets that `secretPaths` names in
 * `properties`. A list is named whole, as drift does not descend into one.
 */
export function renderedDefinitionSecretPaths(
  properties: Bag,
  secretPaths: ReadonlySet<string>
): string[] {
  if (!isRenderedElsewhere(properties)) return [];
  const key = declaredBodyKey(properties);
  const substitutions = properties['DefinitionSubstitutions'];
  const holdsPath = (path: string): boolean =>
    [...secretPaths].some((secret) => secret === path || secret.startsWith(`${path}.`));
  const secretNames = isPlainObject(substitutions)
    ? Object.keys(substitutions).filter(
        (name) =>
          secretPaths.has('DefinitionSubstitutions') || holdsPath(`DefinitionSubstitutions.${name}`)
      )
    : [];
  const allNames = isMaskLeaf(substitutions);
  if (key === undefined) return allNames || secretNames.length > 0 ? ['Definition'] : [];
  const bodyIsSecret = holdsPath(key);
  if (secretNames.length === 0 && !allNames) {
    // Of a body masked whole, the baseline holds the mask at each place already.
    if (!bodyIsSecret || isMaskLeaf(properties[key])) return [];
  }
  const marked = markedDefinitionOf(
    {
      [key]: properties[key],
      DefinitionSubstitutions: allNames
        ? SECRET_MASK
        : Object.fromEntries(secretNames.map((name) => [name, SECRET_MASK])),
    },
    { isSecretReference: () => bodyIsSecret }
  );
  if (marked === undefined) return [];
  if (marked === 'unplaced' || marked.parsed === undefined) return ['Definition'];
  const paths = new Set<string>();
  const walk = (value: unknown, path: string, list: string | undefined): void => {
    if (typeof value === 'string') {
      if (value.includes(MARK)) paths.add(list ?? path);
    } else if (Array.isArray(value)) {
      value.forEach((item) => walk(item, path, list ?? path));
    } else if (isPlainObject(value)) {
      for (const [name, child] of Object.entries(value)) {
        if (name.includes(MARK)) paths.add(list ?? path);
        else walk(child, `${path}.${name}`, list);
      }
    }
  };
  walk(marked.parsed, 'Definition', undefined);
  return [...paths];
}
