import { createHash } from 'node:crypto';
import { SECRET_MASK } from './pairs.js';
import { hasPlainPrototype } from './redact-path/json-equality.js';
import { RENDERED_DEFINITION_KEYS } from './redact-path/definition.js';
import { dynamicReferenceSpans } from './redact-path/reference-tokens.js';
import { isMaskLeaf, mentionsDynamicReference, mentionsMask } from './recorded-secrecy.js';
import { escapeRegExp, isPlainObject } from './rules.js';

/**
 * A service that takes a definition as text reads it back rendered and under another key, so no
 * path of the template names where its secrets stand.
 */

const MARK = '\u{E002}';
const MARKS = new RegExp(`${MARK}(\\d+)${MARK}`, 'gu');

type Bag = Record<string, unknown>;

/** `text` is what the record spells there; undefined when only the mask may stand for it. */
interface Span {
  readonly start: number;
  readonly end: number;
  readonly text: string | undefined;
}

interface MarkedSecret {
  readonly text: string | undefined;
  /** The placeholder it fills, which some services leave as written. */
  readonly placeholder: string | undefined;
  readonly inString: boolean;
}

interface MarkedDefinition {
  /** The rendered body with a mark for each secret. */
  readonly text: string;
  /** `text` parsed; undefined when it is no JSON. */
  readonly parsed: unknown;
  readonly secrets: readonly MarkedSecret[];
}

export interface DefinitionEvidence {
  readonly isSecretReference: (token: string) => boolean;
  /** The properties as sent, and the template they were resolved from. */
  readonly sent?: Bag | undefined;
  readonly source?: Bag | undefined;
  /** Every plaintext, or part of one, this resource's resolution handled. */
  readonly secretTexts?: readonly string[] | undefined;
  /** The record's `provenDefinitionHash`. */
  readonly proof?: string | undefined;
}

function declaredBodyKey(properties: Bag): 'DefinitionString' | 'Definition' | undefined {
  if (properties['DefinitionString'] !== undefined) return 'DefinitionString';
  return properties['Definition'] !== undefined ? 'Definition' : undefined;
}

function isRenderedElsewhere(properties: Bag): boolean {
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
    for (const [i, part] of (join[1] as unknown[]).entries()) {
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

/** What stands between `literals` in `text`, unless the texts allow more than one answer. */
function partsBetween(
  text: string,
  literals: readonly string[]
): Array<{ start: number; end: number }> | undefined {
  const first = literals[0]!;
  const last = literals.at(-1)!;
  if (literals.length < 2 || !text.startsWith(first) || !text.endsWith(last)) return undefined;
  const to = text.length - last.length;
  const middle = literals.slice(1, -1);
  const parts: Array<{ start: number; end: number }> = [];
  let at = first.length;
  for (const literal of middle) {
    const found = text.indexOf(literal, at);
    if (found < 0) return undefined;
    parts.push({ start: at, end: found });
    at = found + literal.length;
  }
  if (at > to) return undefined;
  parts.push({ start: at, end: to });
  let end = to;
  for (const [i, literal] of [...middle.entries()].reverse()) {
    const found = end < literal.length ? -1 : text.lastIndexOf(literal, end - literal.length);
    if (found !== parts[i]!.end) return undefined;
    end = found;
  }
  return parts;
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
  // The first alternative that matches wins, so a value that holds another stands before it.
  held.sort((a, b) => b.length - a.length);
  const values = held.map(escapeRegExp).join('|');
  return [...body.matchAll(new RegExp(values, 'g'))].map(({ index, 0: text }) => ({
    start: index,
    end: index + text.length,
    text: undefined,
  }));
}

function spansOfRecorded(body: string, isSecretReference: (token: string) => boolean): Span[] {
  const spans: Span[] = dynamicReferenceSpans(body)
    .map(({ start, end }) => ({ start, end, text: body.slice(start, end) }))
    .filter(({ text }) => isSecretReference(text));
  let at = body.indexOf(SECRET_MASK);
  while (at >= 0) {
    const end = at + SECRET_MASK.length;
    spans.push({ start: at, end, text: undefined });
    at = body.indexOf(SECRET_MASK, end);
  }
  return spans.sort((a, b) => a.start - b.start);
}

function holdsSecret(text: string, isSecretReference: (token: string) => boolean): boolean {
  return (
    mentionsMask(text) ||
    dynamicReferenceSpans(text).some(({ start, end }) => isSecretReference(text.slice(start, end)))
  );
}

function holdsSecretAnywhere(
  value: unknown,
  isSecretReference: (token: string) => boolean
): boolean {
  if (typeof value === 'string') return holdsSecret(value, isSecretReference);
  if (Array.isArray(value)) {
    return value.some((item) => holdsSecretAnywhere(item, isSecretReference));
  }
  return (
    isPlainObject(value) &&
    Object.entries(value).some(
      ([key, child]) =>
        holdsSecret(key, isSecretReference) || holdsSecretAnywhere(child, isSecretReference)
    )
  );
}

function filledText(substitutions: unknown, name: string): string | undefined {
  if (!isPlainObject(substitutions) || !Object.hasOwn(substitutions, name)) return undefined;
  const value = substitutions[name];
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : undefined;
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Fills the placeholders as the service does, with a mark for each secret. */
function render(
  body: string,
  spans: readonly Span[],
  substitutions: unknown,
  isSecretReference: (token: string) => boolean,
  isSentEmpty: (name: string) => boolean
): MarkedDefinition {
  const secrets: MarkedSecret[] = [];
  const out: string[] = [];
  let inString = false;
  let isEscaped = false;
  const feed = (literal: string): void => {
    out.push(literal);
    const special = /["\\]/g;
    if (isEscaped && literal !== '') {
      isEscaped = false;
      special.lastIndex = 1;
    }
    for (let found = special.exec(literal); found !== null; found = special.exec(literal)) {
      if (found[0] === '"') inString = !inString;
      else if (inString) {
        special.lastIndex = found.index + 2;
        isEscaped = special.lastIndex > literal.length;
        if (isEscaped) return;
      }
    }
  };
  const mark = (recorded: string | undefined, placeholder?: string): void => {
    // Outside quotes the service decodes the value, which no recorded text spells.
    const text = inString ? recorded : undefined;
    const marked = `${MARK}${secrets.push({ text, placeholder, inString }) - 1}${MARK}`;
    out.push(inString ? marked : `"${marked}"`);
  };
  const placeholders = /\$\{([^{}]+)\}/g;
  let at = 0;
  const feedUntil = (end: number): void => {
    for (;;) {
      placeholders.lastIndex = at;
      const placeholder = placeholders.exec(body);
      if (placeholder === null || placeholder.index >= end) break;
      const name = placeholder[1]!;
      const filled = isMaskLeaf(substitutions) ? SECRET_MASK : filledText(substitutions, name);
      if (filled === undefined) {
        feed(body.slice(at, placeholder.index + 1));
        at = placeholder.index + 1;
        continue;
      }
      feed(body.slice(at, placeholder.index));
      if (!holdsSecret(filled, isSecretReference)) feed(filled);
      else if (!isSentEmpty(name)) {
        mark(mentionsMask(filled) ? undefined : filled, placeholder[0]);
      }
      at = placeholder.index + placeholder[0].length;
    }
    if (at < end) feed(body.slice(at, end));
    at = Math.max(at, end);
  };
  for (const span of spans) {
    feedUntil(span.start);
    mark(span.text);
    at = span.end;
  }
  feedUntil(body.length);
  const text = out.join('');
  return { text, parsed: parsedJson(text), secrets };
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

function hasSameShape(marked: unknown, sent: unknown): boolean {
  if (typeof marked === 'string' && marked.includes(MARK)) return true;
  if (Array.isArray(marked)) {
    return (
      Array.isArray(sent) &&
      sent.length === marked.length &&
      marked.every((item, i) => hasSameShape(item, sent[i]))
    );
  }
  if (!isPlainObject(marked)) return marked === sent;
  const keys = Object.keys(marked);
  return (
    isPlainObject(sent) &&
    Object.keys(sent).length === keys.length &&
    keys.every(
      (key) =>
        key.includes(MARK) || (Object.hasOwn(sent, key) && hasSameShape(marked[key], sent[key]))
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

function isMarked(value: unknown): boolean {
  if (typeof value === 'string') return value.includes(MARK);
  if (Array.isArray(value)) return value.some(isMarked);
  return (
    isPlainObject(value) &&
    Object.entries(value).some(([key, child]) => key.includes(MARK) || isMarked(child))
  );
}

/** Whether `held` spells every public value of `marked`, so both list the same items in one order. */
function pairs(marked: unknown, held: unknown): boolean {
  if (typeof marked === 'string' && marked.includes(MARK)) return true;
  if (Array.isArray(marked)) {
    return (
      Array.isArray(held) &&
      held.length === marked.length &&
      marked.every((item, i) => pairs(item, held[i]))
    );
  }
  if (isPlainObject(marked)) {
    return (
      isPlainObject(held) &&
      Object.entries(marked).every(
        ([key, child]) =>
          key.includes(MARK) || (Object.hasOwn(held, key) && pairs(child, held[key]))
      )
    );
  }
  return marked === held;
}

interface Placed {
  readonly value: unknown;
  /** Whether the value itself shows that it stands at the marked place. */
  readonly sure: boolean;
}

const MASKED: Placed = { value: SECRET_MASK, sure: false };

/**
 * The record's own spelling, where that resolves to what the service holds; else the mask.
 *
 * @internal Exported for its unit tests.
 */
export function placedLeaf(
  marked: string,
  held: unknown,
  secrets: readonly MarkedSecret[],
  secretTexts: readonly string[] | undefined
): Placed {
  if (isMaskLeaf(held)) return { value: held, sure: true };
  if (typeof held !== 'string') return MASKED;
  const found = [...marked.matchAll(MARKS)].map((match) => secrets[Number(match[1])]!);
  const spell = (textOf: (secret: MarkedSecret) => string | undefined): string | undefined =>
    found.every((secret) => textOf(secret) !== undefined)
      ? marked.replace(MARKS, (_mark, i: string) => textOf(secrets[Number(i)]!)!)
      : undefined;
  if (held === spell((secret) => secret.placeholder)) return { value: held, sure: true };
  const recorded = spell((secret) => secret.text);
  if (recorded === undefined) return MASKED;
  if (held === recorded) return { value: held, sure: true };
  if (found.length !== 1 || mentionsDynamicReference(held)) return MASKED;
  const [before, after] = marked.split(MARKS).filter((_, i) => i % 2 === 0) as [string, string];
  if (held.length <= before.length + after.length) return MASKED;
  const value = held.slice(before.length, held.length - after.length);
  const isSpelled =
    held.startsWith(before) &&
    held.endsWith(after) &&
    // The reference resolves to the text as sent, which an escape makes another one.
    JSON.stringify(value) === `"${value}"` &&
    secretTexts?.includes(value) !== false;
  return isSpelled ? { value: recorded, sure: true } : MASKED;
}

/** Whether `value` holds anything; a flow adds empty lists to its nodes. */
function holdsAnything(value: unknown): boolean {
  if (value === null || value === undefined || value === '') return false;
  return typeof value !== 'object' || Object.values(value).some(holdsAnything);
}

/** Whether `held` holds nothing at a place `marked` does not have. */
function hasOnlyPlacesOf(marked: unknown, held: unknown): boolean {
  if (!holdsAnything(held) || (typeof marked === 'string' && marked.includes(MARK))) return true;
  if (Array.isArray(held)) {
    return (
      Array.isArray(marked) &&
      held.length <= marked.length &&
      held.every((item, i) => hasOnlyPlacesOf(marked[i], item))
    );
  }
  if (typeof held === 'object') {
    return (
      isPlainObject(marked) &&
      Object.entries(held as Bag).every(
        ([key, child]) =>
          !holdsAnything(child) ||
          (Object.hasOwn(marked, key) && hasOnlyPlacesOf(marked[key], child))
      )
    );
  }
  return marked === null || typeof marked !== 'object';
}

interface Placing {
  readonly secrets: readonly MarkedSecret[];
  readonly secretTexts: readonly string[] | undefined;
  /** Whether every value was seen to end where its text does. */
  readonly isProven: boolean;
  isMemberGone: boolean;
}

/** Returns `held` itself where it holds nothing to hide. */
function placed(marked: unknown, held: unknown, placing: Placing): Placed {
  if (!isMarked(marked) || isMaskLeaf(held)) return { value: held, sure: true };
  if (typeof marked === 'string') {
    return placedLeaf(marked, held, placing.secrets, placing.secretTexts);
  }
  if (Array.isArray(marked)) {
    if (!Array.isArray(held) || held.length !== marked.length) return MASKED;
    const items = marked.map((item, i) => placed(item, held[i], placing));
    const sure = items.every((item) => item.sure);
    if (!sure && !pairs(marked, held)) return MASKED;
    const isSame = items.every(({ value }, i) => value === held[i]);
    return { value: isSame ? held : items.map(({ value }) => value), sure };
  }
  if (!isPlainObject(held) || !hasPlainPrototype(held)) return MASKED;
  const places = marked as Bag;
  if (
    !placing.isProven &&
    Object.entries(held).some(([key, child]) => !Object.hasOwn(places, key) && holdsAnything(child))
  ) {
    return MASKED;
  }
  let out = held;
  let sure = true;
  for (const [key, child] of Object.entries(places)) {
    if (key.includes(MARK)) return MASKED;
    if (!isMarked(child)) continue;
    if (!Object.hasOwn(held, key)) {
      placing.isMemberGone = true;
      sure = false;
      continue;
    }
    const below = placed(child, held[key], placing);
    if (below.value !== held[key]) {
      if (out === held) out = Object.assign(Object.create(null) as Bag, held);
      out[key] = below.value;
    }
    sure &&= below.sure;
  }
  return { value: out, sure };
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
    if (typeof inString !== 'string') return undefined;
    const alone = parsedJson(text);
    texts.push(text, inString, ...(alone === undefined ? [] : [String(alone)]));
  }
  return texts;
}

function maskLeavesHolding(value: unknown, texts: readonly string[]): unknown {
  const holds = (text: string): boolean => texts.some((secret) => text.includes(secret));
  if (typeof value === 'string') return holds(value) ? SECRET_MASK : value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return texts.includes(String(value)) ? SECRET_MASK : value;
  }
  if (Array.isArray(value)) return value.map((item) => maskLeavesHolding(item, texts));
  if (!isPlainObject(value) || !hasPlainPrototype(value)) return value;
  if (Object.keys(value).some(holds)) return SECRET_MASK;
  const out = Object.create(null) as Bag;
  for (const [key, child] of Object.entries(value)) out[key] = maskLeavesHolding(child, texts);
  return out;
}

/** Of a definition that holds its masks already, so it tells nothing of a secret. */
export function provenDefinitionHashOf(bag: Bag): string {
  const held = [...RENDERED_DEFINITION_KEYS].map((key) => bag[key] ?? null);
  return createHash('sha256').update(JSON.stringify(held)).digest('hex');
}

export interface MaskedDefinition {
  readonly bag: Bag;
  /** Whether every secret in it was seen at its place, which a later reader cannot repeat. */
  readonly isProven: boolean;
}

/** Masks, or spells as the record does, each secret of a definition the service rendered. */
export function maskRenderedDefinition(
  bag: Bag,
  properties: Bag,
  evidence: DefinitionEvidence
): MaskedDefinition {
  const asIs: MaskedDefinition = { bag, isProven: false };
  if (!isRenderedElsewhere(properties)) return asIs;
  const keys = [...RENDERED_DEFINITION_KEYS].filter(
    (key) => bag[key] !== undefined && bag[key] !== null && !isMaskLeaf(bag[key])
  );
  if (keys.length === 0) return asIs;
  const { isSecretReference, sent, secretTexts, proof } = evidence;
  const key = declaredBodyKey(properties);
  const isReadable =
    !(key !== undefined && isMaskLeaf(properties[key])) &&
    !holdsSecretAnywhere(properties['DefinitionSubstitutions'], isSecretReference) &&
    !(key !== undefined && holdsSecretAnywhere(properties[key], isSecretReference));
  if (isReadable) return asIs;
  const isSent = isSentInFull(properties, sent, isSecretReference);
  if (!isSent && proof !== undefined && proof === provenDefinitionHashOf(bag)) {
    return { bag, isProven: true };
  }
  const marked = markedDefinitionOf(properties, evidence);
  if (marked === undefined) return { bag, isProven: isSent };
  let out = bag;
  let isProven = isSent;
  for (const definitionKey of keys) {
    const held = bag[definitionKey];
    let next: unknown = SECRET_MASK;
    if (marked === 'unplaced') {
      const texts = key === undefined && isSent ? sentSecretsOf(properties, sent) : undefined;
      if (texts === undefined) isProven = false;
      else next = maskLeavesHolding(held, texts);
    } else {
      const body = typeof held === 'string' ? marked.text : marked.parsed;
      const isWithin =
        isSent && (typeof held === 'string' || !breaksOut(marked, sent, secretTexts));
      isProven &&= isWithin;
      if (body !== undefined && (isWithin || !isSent)) {
        const placing: Placing = {
          secrets: marked.secrets,
          secretTexts,
          isProven: isWithin,
          isMemberGone: false,
        };
        next = placed(body, held, placing).value;
        if (placing.isMemberGone && !hasOnlyPlacesOf(body, held)) next = SECRET_MASK;
      }
    }
    if (next !== held) out = { ...out, [definitionKey]: next };
  }
  return { bag: out, isProven };
}

/** Whether a secret of `properties` ends the text it stands in, so that its rest stands anywhere. */
export function definitionSecretBreaksOut(
  properties: Bag,
  resolved: Bag,
  isSecretReference: (token: string) => boolean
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
    !hasSameShape(marked.parsed, definition)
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
