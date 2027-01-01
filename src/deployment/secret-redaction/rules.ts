import { SAFE_MSG_ALTERED_CHAR, safeMsg } from '../../utils/display-safe.js';

export const MIN_NEEDLE_LENGTH = 4;

/**
 * For printing only: a persist-side detector must never match a flattened spelling the persisted
 * value does not hold.
 */
export function printingNeedles(values: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const value of values) {
    if (value.length < MIN_NEEDLE_LENGTH) continue;
    out.add(value);
    const flat = flattenedSpelling(value);
    if (flat !== undefined && flat.trim().length >= MIN_NEEDLE_LENGTH) out.add(flat);
    for (const quoted of quotedSpellings(value)) out.add(quoted);
  }
  return [...out];
}

const PLAIN_IN_ANY_QUOTE = /^[ !#-&(-[\]-~]*$/;
const inJson = (text: string): string => JSON.stringify(text).slice(1, -1);
/** Python's `json.dumps` writes every character outside printable ASCII as an escape. */
const inAsciiJson = (text: string): string =>
  inJson(text).replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
/**
 * Python prints a text holding `"` between `'`. The text around the value may hold the `"`, so
 * this spelling does not depend on the value holding one.
 */
const inPythonQuotes = (text: string): string =>
  inJson(text)
    .replace(/\\"/g, '"')
    .replace(/'/g, "\\'")
    .replace(/[\u007f-\u00a0\u00ad]/g, (char) => `\\x${char.charCodeAt(0).toString(16)}`);

/** How an error text spells the value when it quotes a request, and quotes that text once more. */
function quotedSpellings(value: string): string[] {
  if (PLAIN_IN_ANY_QUOTE.test(value)) return [];
  return [value, inJson(value), inAsciiJson(value), inPythonQuotes(value)].flatMap((text) => [
    text,
    inJson(text),
    inAsciiJson(text),
  ]);
}

/**
 * Mask values too short to search for anywhere in a text, only where no letter or digit touches
 * them. `quoted` also asks for an unbroken run after a quote or `=`, as in `"db://app:z8@host"`:
 * without that, cdkd's own lines would lose counts and words. `alone` is for text a handler wrote.
 */
export function maskShortValues(
  text: string,
  values: Iterable<string>,
  where: 'quoted' | 'alone',
  mask: string
): string {
  const spellings = new Set<string>();
  for (const value of values) {
    if (value.length >= MIN_NEEDLE_LENGTH || value.trim() === '' || /^\*+$/.test(value)) continue;
    for (const spelling of [value, ...quotedSpellings(value)]) {
      if (text.includes(spelling)) spellings.add(spelling);
    }
  }
  if (spellings.size === 0) return text;
  const any = [...spellings]
    .sort((a, b) => b.length - a.length)
    // A number is also left alone in a version, a time or a decimal.
    .map((s) => escapeRegExp(s) + (/^[0-9]+$/.test(s) ? '(?![.:][0-9])' : ''))
    .join('|');
  // The bound keeps a long unbroken line from being rescanned at every match.
  const inRun = where === 'quoted' ? `(?=${any})(?<=["'=](?:[^"'\\s\\\\]|\\\\/){0,512})` : '';
  // A line break is written `\n` in quoted text: its letter does not touch the value.
  const start = '(?:(?<![A-Za-z0-9_])|(?<=\\\\[nrt]))';
  return text.replace(new RegExp(`${start}${inRun}(?:${any})(?![A-Za-z0-9_])`, 'g'), () => mask);
}

const FLATTENED_MEMO_CAP = 4096;
const flattenedMemo = new Map<string, string>();

function flattenedSpelling(value: string): string | undefined {
  if (!SAFE_MSG_ALTERED_CHAR.test(value)) return undefined;
  let flat = flattenedMemo.get(value);
  if (flat === undefined) {
    flat = safeMsg`${value}`;
    if (flattenedMemo.size >= FLATTENED_MEMO_CAP) flattenedMemo.clear();
    flattenedMemo.set(value, flat);
  }
  return flat === value ? undefined : flat;
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function maskMatchSpans(text: string, needles: readonly string[], mask: string): string {
  const spans: Array<[number, number]> = [];
  for (const needle of needles) {
    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
      spans.push([at, at + needle.length]);
    }
  }
  if (spans.length === 0) return text;
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = '';
  let cursor = 0;
  let [start, end] = spans[0]!;
  for (const [nextStart, nextEnd] of spans.slice(1)) {
    if (nextStart < end) {
      end = Math.max(end, nextEnd);
      continue;
    }
    out += text.slice(cursor, start) + mask;
    cursor = end;
    [start, end] = [nextStart, nextEnd];
  }
  return out + text.slice(cursor, start) + mask + text.slice(end);
}

export type MatchSpan = { start: number; end: number };

/** The first needle at or after `from`; of two at one place, the longer. */
export type NeedleSearch = (text: string, from: number) => MatchSpan | undefined;

/** A RegExp alternative of some 32,000 characters throws. */
const MAX_REGEXP_NEEDLE_LENGTH = 10_000;

export function buildNeedleSearch(values: Iterable<string>): NeedleSearch | undefined {
  const needles = Array.from(new Set(values))
    .filter((v) => v.length >= MIN_NEEDLE_LENGTH)
    .sort((a, b) => b.length - a.length);
  if (needles.length === 0) return undefined;
  const long = needles.filter((v) => v.length > MAX_REGEXP_NEEDLE_LENGTH);
  const short = needles.slice(long.length);
  const pattern = short.length > 0 ? new RegExp(short.map(escapeRegExp).join('|'), 'g') : undefined;
  return (text, from) => {
    let first: MatchSpan | undefined;
    for (const needle of long) {
      const start = text.indexOf(needle, from);
      if (start !== -1 && (!first || start < first.start))
        first = { start, end: start + needle.length };
    }
    if (pattern) {
      pattern.lastIndex = from;
      const match = pattern.exec(text);
      if (match && (!first || match.index < first.start))
        first = { start: match.index, end: match.index + match[0].length };
    }
    return first;
  };
}

/**
 * Never pair AWS readback arrays blindly by position (AWS reorders). Trust any {{resolve:}} only
 * from a STATE source.
 */
export interface PathSourceRules {
  descendArrays: boolean;
  trustAnyExpression: boolean;
  sourceIsSameGeneration: boolean;
  /**
   * Set only when the bag lands in observedProperties: a mask in `properties` blocks export and
   * rollback replay. Absent means no.
   */
  failClosedOnUncertifiedPositions?: boolean;
  /**
   * Only a template source's plain literal is known public; a state source may hold plaintext from
   * an older cdkd. Absent means no.
   */
  sourceIsTemplate?: boolean;
  bagIsPreviousGeneration?: boolean;
  /** Further identity keys of this resource type's lists, from `listKeysOf`. */
  listKeys?: readonly string[];
}

/**
 * Same-generation stays false: the deploy persist path also walks records this pass never rewrote
 * against the current template.
 */
export const TEMPLATE_DERIVED_RULES: PathSourceRules = {
  descendArrays: true,
  trustAnyExpression: false,
  sourceIsSameGeneration: false,
  sourceIsTemplate: true,
};

export const TEMPLATE_PREVIOUS_GENERATION_RULES: PathSourceRules = {
  ...TEMPLATE_DERIVED_RULES,
  bagIsPreviousGeneration: true,
};

export const TEMPLATE_SOURCED_RULES: PathSourceRules = {
  descendArrays: false,
  trustAnyExpression: false,
  sourceIsSameGeneration: false,
  sourceIsTemplate: true,
};

/**
 * Must not fail closed: replayed baselines (journal previousState) would gain masks that a
 * rollback then persists.
 */
export const STATE_SOURCED_READBACK_RULES: PathSourceRules = {
  descendArrays: false,
  trustAnyExpression: true,
  sourceIsSameGeneration: true,
};

/**
 * Only for a bag that becomes observedProperties: a mask written into `properties` is a
 * regression.
 */
export const STATE_SOURCED_BASELINE_RULES: PathSourceRules = {
  descendArrays: false,
  trustAnyExpression: true,
  sourceIsSameGeneration: true,
  failClosedOnUncertifiedPositions: true,
};

/**
 * Not same-generation: scrub has already moved `properties` to today's template, which may hold
 * undeployed references.
 */
export const STATE_SOURCED_CROSS_GENERATION_RULES: PathSourceRules = {
  descendArrays: false,
  trustAnyExpression: true,
  sourceIsSameGeneration: false,
};

export const STATE_DERIVED_RULES: PathSourceRules = {
  descendArrays: true,
  trustAnyExpression: true,
  sourceIsSameGeneration: true,
};

export function isDynamicReferenceString(value: unknown): value is string {
  return typeof value === 'string' && value.includes('{{resolve:');
}

/** Must match the resolver's `([^}]+)` grammar: excluding `{` too persists resolved plaintext. */
export const DYNAMIC_REFERENCE_INNER_CHAR = '[^}]';

export const DYNAMIC_REFERENCE_INNER = `${DYNAMIC_REFERENCE_INNER_CHAR}+`;

export const WHOLE_DYNAMIC_REFERENCE_PATTERN = new RegExp(
  `^\\{\\{resolve:${DYNAMIC_REFERENCE_INNER}\\}\\}$`
);

export function isSingleDynamicReferenceToken(value: string): boolean {
  return WHOLE_DYNAMIC_REFERENCE_PATTERN.test(value);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
