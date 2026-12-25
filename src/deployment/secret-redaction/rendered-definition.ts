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

export const MARK = '\u{E002}';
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

export interface MarkedDefinition {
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

export function spansOfRecorded(
  body: string,
  isSecretReference: (token: string) => boolean
): Span[] {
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

export function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Fills the placeholders as the service does, with a mark for each secret. */
export function render(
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

export function hasSameShape(marked: unknown, sent: unknown): boolean {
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

/** `marked` with `textOf` each secret in the place of its mark; undefined when one has none. */
function spelled(
  marked: string,
  secrets: readonly MarkedSecret[],
  textOf: (secret: MarkedSecret) => string | undefined
): string | undefined {
  let isWhole = true;
  const text = marked.replace(MARKS, (_mark, i: string) => {
    const own = textOf(secrets[Number(i)]!);
    isWhole &&= own !== undefined;
    return own ?? '';
  });
  return isWhole ? text : undefined;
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
  if (held === spelled(marked, secrets, (secret) => secret.placeholder))
    return { value: held, sure: true };
  const recorded = spelled(marked, secrets, (secret) => secret.text);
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

/** A flow adds these lists to its nodes. */
function isAddedList(key: string, value: unknown): boolean {
  return /^(in|out)puts$/i.test(key) && Array.isArray(value) && value.length === 0;
}

/** Whether `held` holds nothing at a place `marked` does not have. */
export function hasOnlyPlacesOf(marked: unknown, held: unknown): boolean {
  if (typeof marked === 'string' && marked.includes(MARK)) return true;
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
          isAddedList(key, child) ||
          (Object.hasOwn(marked, key) && hasOnlyPlacesOf(marked[key], child))
      )
    );
  }
  return marked === null || typeof marked !== 'object';
}

type Path = readonly (string | number)[];

/** A place of a recorded definition that holds a secret. */
interface SecretPlace {
  readonly path: Path;
  /** The texts around its secrets. */
  readonly literals: readonly string[];
  /** Texts there that show no secret: the reference, or a placeholder the service left. */
  readonly harmless?: readonly (string | undefined)[];
  /** What the record resolves to there. */
  readonly expected?: unknown;
}

function childAt(value: unknown, segment: string | number): unknown {
  if (Array.isArray(value)) return typeof segment === 'number' ? value[segment] : undefined;
  return isPlainObject(value) && Object.hasOwn(value, segment) ? value[segment] : undefined;
}

export const valueAt = (value: unknown, path: Path): unknown => path.reduce(childAt, value);

/** Calls `visit` with each text, number and boolean, and each key as a text of its own. */
function eachText(
  value: unknown,
  visit: (text: string, path: Path, isKey: boolean) => void,
  path: Path = []
): void {
  if (value === null || value === undefined || value === '') return;
  if (typeof value !== 'object') {
    visit(String(value), path, false);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => eachText(item, visit, [...path, i]));
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (isAddedList(key, child)) continue;
    visit(key, [...path, key], true);
    eachText(child, visit, [...path, key]);
  }
}

/**
 * Whether `held`, read back in a definition, shows a text that may be a secret which left its
 * place: the service holds a renamed or copied state under keys the record does not have.
 */
export interface MayShowASecret {
  (recorded: unknown, held: unknown): boolean;
  /** The same of a key of the readback. */
  key(text: string): boolean;
}

export function strayTextTest(
  places: readonly SecretPlace[],
  isPublic: (text: string) => boolean,
  live: unknown
): MayShowASecret {
  const needles = new Set<string>();
  /** Some place holds what the record cannot vouch for. */
  let isOpen = false;
  /** Some place does not hold its secret any more. */
  let isLost = false;
  for (const { path, literals, harmless = [], expected } of places) {
    const held = valueAt(live, path);
    if (isMaskLeaf(held)) continue;
    if (held === null || held === undefined || typeof held === 'object') {
      isLost = true;
      continue;
    }
    const text = String(held);
    if (harmless.includes(text)) continue;
    const parts = partsBetween(
      text,
      literals.filter((literal, i) => literal !== '' || i === 0 || i === literals.length - 1)
    );
    if (parts === undefined) needles.add(text);
    else for (const { start, end } of parts) needles.add(text.slice(start, end));
    if (parts !== undefined && held === expected) continue;
    isOpen = true;
    if (parts === undefined || isPublic(text)) isLost = true;
  }
  needles.delete('');
  const isStray = (text: string, isAdded: boolean): boolean =>
    !isPublic(text) &&
    !isMaskLeaf(text) &&
    (isLost ||
      (isOpen && isAdded) ||
      [...needles].some(
        // Fewer characters of a longer secret than this tell nothing.
        (needle) => text.includes(needle) || (text.length > 2 && needle.includes(text))
      ));
  const test = (recorded: unknown, held: unknown): boolean => {
    let isFound = false;
    eachText(held, (text, below) => {
      const listsMatch = below.every((segment, i) => {
        if (typeof segment !== 'number') return true;
        const [was, now] = [recorded, held].map((side) => valueAt(side, below.slice(0, i)));
        return Array.isArray(was) && Array.isArray(now) && was.length === now.length;
      });
      const was = valueAt(recorded, below);
      const isAdded = !listsMatch || was === undefined || was === null || typeof was === 'object';
      if (isStray(text, isAdded)) isFound = true;
    });
    return isFound;
  };
  return Object.assign(test, { key: (text: string) => isStray(text, true) });
}

/** The secret places of a marked definition, and whether a text is one of its public ones. */
export function placesOfMarked(
  marked: MarkedDefinition,
  expected?: unknown
): { places: SecretPlace[]; texts: Set<string> } {
  const places: SecretPlace[] = [];
  const texts = new Set<string>();
  eachText(marked.parsed, (text, path) => {
    if (!text.includes(MARK)) {
      texts.add(text);
      return;
    }
    places.push({
      path,
      literals: text.split(MARKS).filter((_, i) => i % 2 === 0),
      harmless: [
        spelled(text, marked.secrets, (secret) => secret.placeholder),
        spelled(text, marked.secrets, (secret) => secret.text),
      ],
      expected: valueAt(expected, path),
    });
  });
  return { places, texts };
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

export interface Placing {
  readonly secrets: readonly MarkedSecret[];
  readonly secretTexts: readonly string[] | undefined;
  /** Whether every value was seen to end where its text does. */
  readonly isProven: boolean;
  isMemberGone: boolean;
}

/** Returns `held` itself where it holds nothing to hide. */
export function placed(marked: unknown, held: unknown, placing: Placing): Placed {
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
    Object.entries(held).some(
      ([key, child]) => !Object.hasOwn(places, key) && !isAddedList(key, child)
    )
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

/** The texts that filled the placeholders, as sent and as JSON spells them. */
function filledSecretsOf(properties: Bag, sent: Bag): string[] {
  const recorded = properties['DefinitionSubstitutions'];
  const raw = sent['DefinitionSubstitutions'];
  if (!isPlainObject(raw)) return [''];
  return Object.entries(raw)
    .filter(([name, value]) => !(isPlainObject(recorded) && recorded[name] === value))
    .map(([, value]) => String(value))
    .filter((text) => text !== '')
    .flatMap((text) => [text, JSON.stringify(text).slice(1, -1)]);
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

/** Whether `text` may be `marked` with some value for each secret. */
function fits(marked: string, text: string): boolean {
  const literals = marked.split(MARKS).filter((_, i) => i % 2 === 0);
  if (literals.length < 2) return marked === text;
  const [first, last] = [literals[0]!, literals.at(-1)!];
  const to = text.length - last.length;
  if (!text.startsWith(first) || !text.endsWith(last)) return false;
  let at = first.length;
  for (const literal of literals.slice(1, -1)) {
    const found = text.indexOf(literal, at);
    if (found < 0) return false;
    at = found + literal.length;
  }
  return at <= to;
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
    proof === provenDefinitionHashOf(observed, true)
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
export function provenDefinitionHashOf(bag: Bag, isAsSent = false): string {
  const held = [...RENDERED_DEFINITION_KEYS].map((key) => bag[key] ?? null);
  return createHash('sha256')
    .update(JSON.stringify(isAsSent ? ['as sent', ...held] : held))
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
  const wasAsSent = proof !== undefined && proof === provenDefinitionHashOf(bag, true);
  const isProvenBefore =
    wasAsSent || (proof !== undefined && proof === provenDefinitionHashOf(bag));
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
      // In a text nothing decodes, each value stands whole.
      const texts = filledSecretsOf(properties, sent);
      if (!texts.some((text) => held.includes(text))) next = held;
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
