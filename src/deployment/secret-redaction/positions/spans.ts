import { isSingleDynamicReferenceToken, MIN_NEEDLE_LENGTH } from '../rules.js';
import { type RecordedSecretValues, resolvedPlaintextOf, SECRET_MASK } from '../pairs.js';
import { redactForState } from '../context.js';
import { provenPublicValue } from '../mask-only.js';
import { dynamicReferenceSpans } from '../redact-path.js';
import { inheritedSubFloorPlaintexts } from '../nested-stack/parameter-tables.js';

/**
 * A middle that is itself a complete token is an already-redacted record, not a plaintext: refuse
 * it.
 */
export function singleSpanFrame(
  bag: string,
  source: string
): { token: string; prefix: string; suffix: string; middle: string } | undefined {
  const spans = dynamicReferenceSpans(source);
  if (spans.length !== 1) return undefined;
  const [span] = spans as [{ start: number; end: number }];
  const token = source.slice(span.start, span.end);
  const prefix = source.slice(0, span.start);
  const suffix = source.slice(span.end);
  if (bag.length <= prefix.length + suffix.length) return undefined;
  if (!bag.startsWith(prefix) || !bag.endsWith(suffix)) return undefined;
  const middle = bag.slice(prefix.length, bag.length - suffix.length);
  if (isSingleDynamicReferenceToken(middle)) return undefined;
  return { token, prefix, suffix, middle };
}

/**
 * The framed middle must equal what THIS pass resolved the token to; shape alone also matches a
 * previous generation's bag.
 */
export function positionByEmbeddedSpan(
  bag: string,
  source: string,
  secrets: RecordedSecretValues,
  bagIsSameGeneration: boolean
): string {
  const frame = singleSpanFrame(bag, source);
  if (frame === undefined) {
    if (dynamicReferenceSpans(source).length >= 2) {
      if (certifiesRenderedLiteral(bag, source, secrets, bagIsSameGeneration)) return source;
      if (bagIsSameGeneration) {
        const mixed = certifiedMixedLiteral(bag, source, secrets);
        if (mixed !== undefined) return mixed;
      }
    }
    return redactForState(bag, { provenance: 'value-scan', secrets });
  }
  const recorded = resolvedPlaintextOf(secrets, frame.token);
  if (recorded === undefined || recorded !== frame.middle) {
    return redactForState(bag, { provenance: 'value-scan', secrets });
  }
  return writeFramedTokenWithinScanBound(bag, secrets, frame, bagIsSameGeneration);
}

function pairedSpans(
  source: string,
  secrets: RecordedSecretValues
): Array<{ start: number; end: number; plaintext: string }> | undefined {
  const spans = dynamicReferenceSpans(source);
  if (spans.length === 0) return undefined;
  const out: Array<{ start: number; end: number; plaintext: string }> = [];
  for (const span of spans) {
    const plaintext = resolvedPlaintextOf(secrets, source.slice(span.start, span.end));
    if (plaintext === undefined || plaintext === '') return undefined;
    if (isSingleDynamicReferenceToken(plaintext)) return undefined;
    out.push({ ...span, plaintext });
  }
  return out;
}

export function renderedTokenOf(
  spelling: string,
  secrets: RecordedSecretValues,
  plaintext: string
): string | undefined {
  const spans = pairedSpans(spelling, secrets);
  if (spans === undefined) return undefined;
  const tokens = new Set(
    spans
      .filter((span) => span.plaintext === plaintext)
      .map((span) => spelling.slice(span.start, span.end))
  );
  return tokens.size === 1 ? [...tokens][0] : undefined;
}

function renderSpans(
  source: string,
  spans: ReadonlyArray<{ start: number; end: number }>,
  textOf: (index: number) => string
): string {
  let out = '';
  let cursor = 0;
  spans.forEach((span, index) => {
    out += source.slice(cursor, span.start) + textOf(index);
    cursor = span.end;
  });
  return out + source.slice(cursor);
}

export function rendersLiteralTo(
  spelling: string,
  secrets: RecordedSecretValues,
  value: string
): boolean {
  // The value scan cannot see a sub-floor secret embedded in text, so certifying a spelling whose
  // literal text holds one would persist it.
  if (literalTextHoldsSubFloorSecret(spelling, secrets)) return false;
  return renderedLiteralSpans(spelling, secrets, value) !== undefined;
}

export function literalTextHoldsSubFloorSecret(
  spelling: string,
  secrets: RecordedSecretValues
): boolean {
  const pieces: string[] = [];
  let cursor = 0;
  for (const span of dynamicReferenceSpans(spelling)) {
    pieces.push(spelling.slice(cursor, span.start));
    cursor = span.end;
  }
  pieces.push(spelling.slice(cursor));
  for (const [plaintext, expression] of secrets) {
    if (plaintext === '' || plaintext.length >= MIN_NEEDLE_LENGTH) continue;
    if (expression === SECRET_MASK) continue;
    if (pieces.some((piece) => piece.includes(plaintext))) return true;
  }
  for (const plaintext of inheritedSubFloorPlaintexts.get(secrets) ?? []) {
    if (pieces.some((piece) => piece.includes(plaintext))) return true;
  }
  return false;
}

function renderedLiteralSpans(
  spelling: string,
  secrets: RecordedSecretValues,
  value: string
): Array<{ start: number; end: number; plaintext: string }> | undefined {
  const spans = pairedSpans(spelling, secrets);
  if (spans === undefined) return undefined;
  if (renderSpans(spelling, spans, (i) => spans[i]!.plaintext) !== value) return undefined;
  return redactForState(spelling, { provenance: 'value-scan', secrets }) === spelling
    ? spans
    : undefined;
}

/**
 * Accept only if the value scan would rewrite exactly these token spans; its silence on a
 * sub-floor secret counts only for a same-generation bag.
 */
export function certifiesRenderedLiteral(
  bag: string,
  source: string,
  secrets: RecordedSecretValues,
  bagIsSameGeneration: boolean
): boolean {
  const spans = renderedLiteralSpans(source, secrets, bag);
  if (spans === undefined) return false;
  const survivors: string[] = [];
  for (const span of spans) {
    const survivor = secrets.get(span.plaintext);
    if (survivor === undefined) return false;
    survivors.push(survivor);
  }
  const scanned = redactForState(bag, { provenance: 'value-scan', secrets });
  if (scanned === renderSpans(source, spans, (i) => survivors[i]!)) return true;
  if (!bagIsSameGeneration) return false;
  return (
    scanned ===
    renderSpans(source, spans, (i) =>
      spans[i]!.plaintext.length >= MIN_NEEDLE_LENGTH ? survivors[i]! : spans[i]!.plaintext
    )
  );
}

function certifiedMixedLiteral(
  bag: string,
  source: string,
  secrets: RecordedSecretValues
): string | undefined {
  if (legacyMixedScan.has(secrets)) return undefined;
  const answer = certifyMixedLiteral(bag, source, secrets);
  if (answer !== undefined) mixedAnswered.add(secrets);
  return answer;
}

const mixedAnswered = new WeakSet<RecordedSecretValues>();
const legacyMixedScan = new WeakSet<RecordedSecretValues>();

export function mixedLiteralAnswered(secrets: RecordedSecretValues): boolean {
  return mixedAnswered.has(secrets);
}

/**
 * Output can hold a short secret in plaintext: use only as a comparison key, never persist or
 * print. `run` must be synchronous.
 */
export function withLegacyMixedScan<T>(secrets: RecordedSecretValues, run: () => T): T {
  if (legacyMixedScan.has(secrets)) return run();
  legacyMixedScan.add(secrets);
  try {
    return run();
  } finally {
    legacyMixedScan.delete(secrets);
  }
}

function certifyMixedLiteral(
  bag: string,
  source: string,
  secrets: RecordedSecretValues
): string | undefined {
  const spans = dynamicReferenceSpans(source);
  const parts: Array<
    { kind: 'secret'; plaintext: string; survivor: string } | { kind: 'public'; value: string }
  > = [];
  for (const span of spans) {
    const token = source.slice(span.start, span.end);
    const plaintext = resolvedPlaintextOf(secrets, token);
    if (plaintext !== undefined) {
      if (plaintext === '' || isSingleDynamicReferenceToken(plaintext)) return undefined;
      const survivor = secrets.get(plaintext);
      if (survivor === undefined) return undefined;
      parts.push({ kind: 'secret', plaintext, survivor });
      continue;
    }
    const value = provenPublicValue(secrets, token);
    if (value === undefined || value === '' || value.includes('{{resolve:')) return undefined;
    parts.push({ kind: 'public', value });
  }
  const secretParts = parts.filter((p) => p.kind === 'secret');
  const publicParts = parts.filter((p) => p.kind === 'public');
  if (secretParts.length === 0 || publicParts.length === 0) return undefined;
  const textOf =
    (secret: (p: { plaintext: string; survivor: string }) => string) =>
    (i: number): string => {
      const part = parts[i]!;
      return part.kind === 'secret' ? secret(part) : part.value;
    };
  if (
    renderSpans(
      source,
      spans,
      textOf((p) => p.plaintext)
    ) !== bag
  )
    return undefined;
  if (redactForState(source, { provenance: 'value-scan', secrets }) !== source) return undefined;
  const scanned = redactForState(bag, { provenance: 'value-scan', secrets });
  const expected = renderSpans(
    source,
    spans,
    textOf((p) => (p.plaintext.length >= MIN_NEEDLE_LENGTH ? p.survivor : p.plaintext))
  );
  if (scanned !== expected) return undefined;
  return renderSpans(source, spans, (i) => {
    const part = parts[i]!;
    return part.kind === 'secret' ? source.slice(spans[i]!.start, spans[i]!.end) : part.value;
  });
}

export function writeFramedTokenWithinScanBound(
  bag: string,
  secrets: RecordedSecretValues,
  frame: { token: string; prefix: string; suffix: string; middle: string },
  bagIsSameGeneration: boolean
): string {
  const scanned = redactForState(bag, { provenance: 'value-scan', secrets });
  const { token, prefix, suffix, middle } = frame;
  // Accept only if the value scan rewrites the middle and nothing else (sub-floor case below
  // aside), so this only chooses among this pass's expressions.
  const survivor = secrets.get(middle);
  if (survivor === undefined) return scanned;
  if (scanned === prefix + survivor + suffix) return prefix + token + suffix;
  // Scan silence counts only on a same-generation bag; test `scanned === bag`, not middle length,
  // so other needles' rewrites still refuse.
  if (bagIsSameGeneration && scanned === bag) return prefix + token + suffix;
  return scanned;
}
