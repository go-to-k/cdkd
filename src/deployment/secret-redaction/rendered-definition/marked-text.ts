import { SECRET_MASK } from '../pairs.js';
import { isMaskLeaf, mentionsMask } from '../recorded-secrecy.js';
import { dynamicReferenceSpans } from '../redact-path/reference-tokens.js';
import { isPlainObject } from '../rules.js';

export const MARK = '\u{E002}';

export const MARKS = new RegExp(`${MARK}(\\d+)${MARK}`, 'gu');

export type Bag = Record<string, unknown>;

/** `text` is what the record spells there; undefined when only the mask may stand for it. */
export interface Span {
  readonly start: number;
  readonly end: number;
  readonly text: string | undefined;
}

export interface MarkedSecret {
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

/** What stands between `literals` in `text`, unless the texts allow more than one answer. */
export function partsBetween(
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

export function holdsSecret(text: string, isSecretReference: (token: string) => boolean): boolean {
  return (
    mentionsMask(text) ||
    dynamicReferenceSpans(text).some(({ start, end }) => isSecretReference(text.slice(start, end)))
  );
}

export function holdsSecretAnywhere(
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

export function filledText(substitutions: unknown, name: string): string | undefined {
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

export function isMarked(value: unknown): boolean {
  if (typeof value === 'string') return value.includes(MARK);
  if (Array.isArray(value)) return value.some(isMarked);
  return (
    isPlainObject(value) &&
    Object.entries(value).some(([key, child]) => key.includes(MARK) || isMarked(child))
  );
}

/** `marked` with `textOf` each secret in the place of its mark; undefined when one has none. */
export function spelled(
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

/** Bedrock adds these lists, empty, to the nodes and prompts of a flow. */
export function isAddedList(key: string, value: unknown): boolean {
  return (
    /^(inputs|outputs|inputVariables|stopSequences)$/i.test(key) &&
    Array.isArray(value) &&
    value.length === 0
  );
}

/** Whether `text` may be `marked` with some value for each secret. */
export function fits(marked: string, text: string): boolean {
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
