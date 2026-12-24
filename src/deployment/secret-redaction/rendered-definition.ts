import { SECRET_MASK } from './pairs.js';
import { hasPlainPrototype } from './redact-path/json-equality.js';
import { RENDERED_DEFINITION_KEYS } from './redact-path/definition.js';
import { dynamicReferenceSpans } from './redact-path/reference-tokens.js';
import { isMaskLeaf, mentionsDynamicReference, mentionsMask } from './recorded-secrecy.js';
import { isPlainObject } from './rules.js';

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

/** The literal texts an unresolved `Fn::Join` or `Fn::Sub` puts around its other parts. */
function literalsAround(source: unknown): string[] | undefined {
  if (!isPlainObject(source)) return undefined;
  const literals = [''];
  const add = (text: string): void => {
    literals[literals.length - 1] += text;
  };
  const addWithReferences = (text: string): void => {
    let at = 0;
    for (const { start, end } of dynamicReferenceSpans(text)) {
      add(text.slice(at, start));
      literals.push('');
      at = end;
    }
    add(text.slice(at));
  };
  const join = source['Fn::Join'];
  if (Array.isArray(join) && typeof join[0] === 'string' && Array.isArray(join[1])) {
    for (const [i, part] of (join[1] as unknown[]).entries()) {
      if (i > 0) add(join[0]);
      if (typeof part === 'string') addWithReferences(part);
      else literals.push('');
    }
    return literals;
  }
  const sub = source['Fn::Sub'];
  const template: unknown = Array.isArray(sub) ? sub[0] : sub;
  if (typeof template !== 'string') return undefined;
  for (const [i, part] of template.split(/\$\{(?!!)[^}]*\}/).entries()) {
    if (i > 0) literals.push('');
    addWithReferences(part.replaceAll('${!', '${'));
  }
  return literals;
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
  const middle = literals.slice(1, -1).filter((literal) => literal !== '');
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

function spansOfSent(body: string, source: unknown, texts: readonly string[]): Span[] {
  const held = texts.filter((text) => text !== '' && body.includes(text));
  const literals = literalsAround(source);
  const parts = (literals && partsBetween(body, literals)) ?? [];
  const secretParts = parts.filter(({ start, end }) =>
    held.some((text) => body.slice(start, end).includes(text))
  );
  if (secretParts.length > 0) return secretParts.map((part) => ({ ...part, text: undefined }));
  held.sort((a, b) => b.length - a.length);
  const spans: Span[] = [];
  for (let i = 0; i < body.length; i++) {
    const text = held.find((candidate) => body.startsWith(candidate, i));
    if (text === undefined) continue;
    spans.push({ start: i, end: i + text.length, text: undefined });
    i += text.length - 1;
  }
  return spans;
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

/** Fills the placeholders as the service does, with a mark for each secret. */
function render(
  body: string,
  spans: readonly Span[],
  substitutions: unknown,
  isSecretReference: (token: string) => boolean
): MarkedDefinition {
  const secrets: MarkedSecret[] = [];
  let text = '';
  let inString = false;
  let escaped = false;
  const feed = (literal: string): void => {
    for (const c of literal) {
      text += c;
      if (escaped) escaped = false;
      else if (inString && c === '\\') escaped = true;
      else if (c === '"') inString = !inString;
    }
  };
  const mark = (recorded: string | undefined, placeholder?: string): void => {
    // Outside quotes the service decodes the value, which no recorded text spells.
    const index = secrets.push({ text: inString ? recorded : undefined, placeholder }) - 1;
    const marked = `${MARK}${index}${MARK}`;
    text += inString ? marked : `"${marked}"`;
  };
  const placeholderAt = /\$\{([^{}]+)\}/y;
  let next = 0;
  for (let i = 0; i < body.length; i++) {
    const span = spans[next];
    if (span?.start === i) {
      mark(span.text);
      next++;
      i = span.end - 1;
      continue;
    }
    placeholderAt.lastIndex = i;
    const placeholder = body[i] === '$' ? placeholderAt.exec(body) : null;
    if (placeholder !== null) {
      const name = placeholder[1]!;
      const value = isMaskLeaf(substitutions)
        ? substitutions
        : isPlainObject(substitutions) && Object.hasOwn(substitutions, name)
          ? substitutions[name]
          : undefined;
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        const filled = String(value);
        if (holdsSecret(filled, isSecretReference)) {
          mark(mentionsMask(filled) ? undefined : filled, placeholder[0]);
        } else {
          feed(filled);
        }
        i += placeholder[0].length - 1;
        continue;
      }
    }
    feed(body[i]!);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    // Left undefined: the text is no JSON.
  }
  return { text, parsed, secrets };
}

/** `unplaced`: the body holds a secret at a place nothing tells. */
function markedDefinitionOf(
  properties: Bag,
  evidence: DefinitionEvidence
): MarkedDefinition | 'unplaced' | undefined {
  const key = declaredBodyKey(properties);
  if (key === undefined) {
    const filled = JSON.stringify(properties['DefinitionSubstitutions']) ?? '';
    return holdsSecret(filled, evidence.isSecretReference) ? 'unplaced' : undefined;
  }
  const { isSecretReference, sent, source, secretTexts = [] } = evidence;
  const declared = properties[key];
  let body: string;
  let spans: Span[];
  if (isMaskLeaf(declared)) {
    const raw = sent?.[key];
    if (typeof raw !== 'string' || isMaskLeaf(raw)) return 'unplaced';
    body = raw;
    spans = spansOfSent(raw, source?.[key], secretTexts);
    if (spans.length === 0) return 'unplaced';
  } else {
    if (typeof declared !== 'string' && (declared === null || typeof declared !== 'object')) {
      return undefined;
    }
    body = typeof declared === 'string' ? declared : JSON.stringify(declared);
    spans = spansOfRecorded(body, isSecretReference);
  }
  if (body.includes(MARK)) return 'unplaced';
  const marked = render(body, spans, properties['DefinitionSubstitutions'], isSecretReference);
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

/** The record's own spelling, where that resolves to what the service holds; else the mask. */
function placedLeaf(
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
  const isSpelled =
    held.length > before.length + after.length &&
    held.startsWith(before) &&
    held.endsWith(after) &&
    secretTexts?.includes(held.slice(before.length, held.length - after.length)) !== false;
  return isSpelled ? { value: recorded, sure: true } : MASKED;
}

/** Undefined when the service holds a marked member under another key. */
function placed(
  marked: unknown,
  held: unknown,
  leaf: (marked: string, held: unknown) => Placed
): Placed | undefined {
  if (!isMarked(marked) || isMaskLeaf(held)) return { value: held, sure: true };
  if (typeof marked === 'string') return leaf(marked, held);
  if (Array.isArray(marked)) {
    if (!Array.isArray(held) || held.length !== marked.length) return MASKED;
    const items: Placed[] = [];
    for (const [i, item] of marked.entries()) {
      const below = placed(item, held[i], leaf);
      if (below === undefined) return MASKED;
      items.push(below);
    }
    const sure = items.every((item) => item.sure);
    return sure || pairs(marked, held) ? { value: items.map(({ value }) => value), sure } : MASKED;
  }
  if (!isPlainObject(held) || !hasPlainPrototype(held)) return MASKED;
  const out = Object.assign(Object.create(null) as Bag, held);
  let sure = true;
  for (const [key, child] of Object.entries(marked as Bag)) {
    if (key.includes(MARK)) return MASKED;
    if (!isMarked(child)) continue;
    const below = Object.hasOwn(held, key) ? placed(child, held[key], leaf) : undefined;
    if (below === undefined) return undefined;
    out[key] = below.value;
    sure &&= below.sure;
  }
  return { value: out, sure };
}

/** What was sent for each substitution the record does not spell as sent. */
function sentSecretsOf(properties: Bag, sent: Bag | undefined): string[] {
  const recorded = properties['DefinitionSubstitutions'];
  const raw = sent?.['DefinitionSubstitutions'];
  if (!isPlainObject(raw)) return [];
  return Object.entries(raw)
    .filter(([name, value]) => !isPlainObject(recorded) || recorded[name] !== value)
    .map(([, value]) => String(value))
    .filter((value) => value !== '');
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

/** Masks, or spells as the record does, each secret of a definition the service rendered. */
export function maskRenderedDefinition(
  bag: Bag,
  properties: Bag,
  evidence: DefinitionEvidence
): Bag {
  if (!isRenderedElsewhere(properties)) return bag;
  const keys = [...RENDERED_DEFINITION_KEYS].filter(
    (key) => bag[key] !== undefined && bag[key] !== null && !isMaskLeaf(bag[key])
  );
  if (keys.length === 0) return bag;
  const marked = markedDefinitionOf(properties, evidence);
  if (marked === undefined) return bag;
  let out = bag;
  for (const key of keys) {
    const held = bag[key];
    let next: unknown = SECRET_MASK;
    if (marked === 'unplaced') {
      const searched =
        declaredBodyKey(properties) === undefined
          ? maskLeavesHolding(held, sentSecretsOf(properties, evidence.sent))
          : held;
      // A mask or a reference in it shows that this pass or an earlier one knew the places.
      const text = JSON.stringify(searched);
      if (mentionsMask(text) || mentionsDynamicReference(text)) next = searched;
    } else {
      const body = typeof held === 'string' ? marked.text : marked.parsed;
      const leaf = (text: string, value: unknown): Placed =>
        placedLeaf(text, value, marked.secrets, evidence.secretTexts);
      if (body !== undefined) next = (placed(body, held, leaf) ?? MASKED).value;
    }
    if (JSON.stringify(next) !== JSON.stringify(held)) out = { ...out, [key]: next };
  }
  return out;
}

/**
 * The paths below `Definition` at which a readback holds the secrets that `secretPaths` names in `properties`. A list
 * is named whole, as drift does not descend into one.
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
