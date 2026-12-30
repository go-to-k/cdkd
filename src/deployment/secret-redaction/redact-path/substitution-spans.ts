import {
  SECRET_MASK,
  intrinsicLeafResolutionOf,
  resolvedExpressionsOf,
  resolvedPlaintextOf,
  type IntrinsicLeafResolution,
  type RecordedSecretValues,
} from '../pairs.js';
import { boundParameterText } from '../../../utils/parameter-types.js';
import { type PathSourceRules, isPlainObject } from '../rules.js';
import { referencesConsumedBy } from '../consumed-references.js';
import { physicalNameCopiesOf } from '../physical-name-copies.js';
import { dynamicReferenceSpans } from './reference-tokens.js';
import {
  literalRenderingSuspended,
  placeTextPieces,
  templateSegmentsOf,
  type Segment,
  type ValueScan,
} from './literal-rendering.js';

interface SubstitutionSpan {
  start: number;
  end: number;
  token: string;
  secret: boolean;
}

function substitutionSpans(
  resolution: IntrinsicLeafResolution,
  bag: string
): SubstitutionSpan[] | undefined {
  if (!resolution.complete || resolution.output !== bag) return undefined;
  const valueOf = new Map<string, { value: string; secret: boolean } | null>();
  for (const { token, value, secret } of resolution.substitutions) {
    const known = valueOf.get(token);
    if (known === undefined) valueOf.set(token, { value, secret });
    else if (known !== null && (known.value !== value || known.secret !== secret)) {
      valueOf.set(token, null);
    }
  }
  const spans: SubstitutionSpan[] = [];
  let rendered = '';
  let cursor = 0;
  for (const span of dynamicReferenceSpans(resolution.input)) {
    const token = resolution.input.slice(span.start, span.end);
    const answer = valueOf.get(token);
    if (answer === undefined || answer === null) return undefined;
    rendered += resolution.input.slice(cursor, span.start);
    spans.push({
      start: rendered.length,
      end: rendered.length + answer.value.length,
      token,
      secret: answer.secret,
    });
    rendered += answer.value;
    cursor = span.end;
  }
  rendered += resolution.input.slice(cursor);
  return rendered === bag ? spans : undefined;
}

export const TAINTED_WITHOUT_SPAN: unique symbol = Symbol('tainted-without-span');

export function positionBySubstitutionSpans(
  bag: unknown,
  source: unknown,
  secrets: RecordedSecretValues,
  rules: PathSourceRules,
  scan: ValueScan
): string | typeof TAINTED_WITHOUT_SPAN | undefined {
  if (rules.sourceIsTemplate !== true || typeof bag !== 'string') return undefined;
  if (!isPlainObject(source)) return undefined;
  if (literalRenderingSuspended()) return undefined;
  const plaintextOf = new Map<string, string>();
  for (const token of resolvedExpressionsOf(secrets)) {
    const plaintext = resolvedPlaintextOf(secrets, token);
    if (plaintext !== undefined && plaintext !== '') plaintextOf.set(token, plaintext);
  }
  const consumed = new Set<string>();
  for (const token of referencesConsumedBy(secrets, source)) {
    if (plaintextOf.has(token)) consumed.add(token);
  }
  // A read can serve the secret without its edge whitespace, as a parameter bound it.
  const tainted = [...consumed].some((t) => {
    const plaintext = plaintextOf.get(t)!;
    return bag.includes(boundParameterText(plaintext) || plaintext);
  });
  const resolution = intrinsicLeafResolutionOf(secrets, source);
  const spans = resolution === undefined ? undefined : substitutionSpans(resolution, bag);
  if (spans === undefined || !spans.some((span) => span.secret)) {
    return tainted ? TAINTED_WITHOUT_SPAN : undefined;
  }
  const segments = templateSegmentsOf(source, secrets) ?? [{ gap: true } as Segment];
  const regions: Segment[][] = [[]];
  let pinned = 0;
  for (const segment of segments) {
    if ('token' in segment && pinned < spans.length && segment.token === spans[pinned]!.token) {
      regions.push([]);
      pinned++;
    } else {
      if ('token' in segment && consumed.has(segment.token)) return SECRET_MASK;
      regions[regions.length - 1]!.push(segment);
    }
  }
  const aligned = pinned === spans.length;
  const copies = [...(physicalNameCopiesOf.get(secrets) ?? [])].filter((c) => c !== '');
  let persisted = '';
  let cursor = 0;
  for (let i = 0; i <= spans.length; i++) {
    const end = i < spans.length ? spans[i]!.start : bag.length;
    const region = bag.slice(cursor, end);
    const pieces = aligned ? placeTextPieces(regions[i]!, region, plaintextOf) : undefined;
    for (const piece of pieces ?? [{ text: region, gap: true }]) {
      if (!piece.gap) {
        persisted += piece.text;
        continue;
      }
      const answer = redactGap(piece.text, secrets, copies, scan);
      if (answer === 'mask') return SECRET_MASK;
      persisted += answer;
    }
    if (i < spans.length) {
      const span = spans[i]!;
      if (span.secret) {
        persisted += span.token;
      } else {
        const answer = redactGap(bag.slice(span.start, span.end), secrets, copies, scan);
        if (answer === 'mask') return SECRET_MASK;
        persisted += answer;
      }
      cursor = span.end;
    }
  }
  return persisted;
}

/**
 * Nothing in a gap is attributed by search: any recorded secret text masks the whole leaf, except
 * physical-name copies.
 */
function redactGap(
  gap: string,
  secrets: RecordedSecretValues,
  copies: readonly string[],
  scan: ValueScan
): string | 'mask' {
  for (const plaintext of secrets.keys()) {
    if (plaintext !== '' && exposedAt(gap, plaintext, copies).length > 0) return 'mask';
  }
  const scanned = scan(gap);
  return typeof scanned === 'string' && scanned === gap ? gap : 'mask';
}

export function exposedAt(text: string, plaintext: string, copies: readonly string[]): number[] {
  const tokens = dynamicReferenceSpans(text).map((s) => [s.start, s.end] as const);
  const copyRanges: Array<readonly [number, number]> = [];
  for (const copy of copies) {
    for (let at = text.indexOf(copy); at !== -1; at = text.indexOf(copy, at + 1)) {
      copyRanges.push([at, at + copy.length]);
    }
  }
  const out: number[] = [];
  for (let at = text.indexOf(plaintext); at !== -1;) {
    const end = at + plaintext.length;
    const shielded =
      tokens.some(([from, to]) => at < to && end > from) ||
      copyRanges.some(([from, to]) => at >= from && end <= to);
    if (shielded) {
      at = text.indexOf(plaintext, at + 1);
      continue;
    }
    out.push(at);
    at = text.indexOf(plaintext, end);
  }
  return out;
}
