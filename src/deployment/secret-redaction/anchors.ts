import {
  isPlainObject,
  isDynamicReferenceString,
  MIN_NEEDLE_LENGTH,
  isSingleDynamicReferenceToken,
  type PathSourceRules,
} from './rules.js';
import {
  subtreeHasDynamicReference,
  deepEqualJsonValue,
  dynamicReferenceSpans,
  DYNAMIC_REFERENCE_TOKEN_SCAN,
  hasPlainPrototype,
  isReadbackProjectedFromState,
} from './redact-path.js';
import { isRecordedSecretExpression } from './mask-only.js';
import { singleSpanFrame } from './positions.js';
import { type RecordedSecretValues } from './pairs.js';
import { refuseUncertifiedReadbackPositions } from './readback-certification.js';

function isDistinguishingAnchor(value: unknown): boolean {
  if (typeof value === 'string') return value !== '';
  if (Array.isArray(value)) return value.some(isDistinguishingAnchor);
  if (isPlainObject(value)) return Object.values(value).some(isDistinguishingAnchor);
  return false;
}

/** Unquoted mask: real strings are JSON-quoted, so no literal can collide with a masked reference. */
const ANCHOR_REFERENCE_MASK = '<ref>';

/**
 * Keys AND list elements are sorted: AWS may reorder lists, and order-sensitive signatures would
 * let swapped elements pair. deepEqualJsonValue stays ordered.
 */
export function anchorSignature(source: unknown): string {
  if (isDynamicReferenceString(source)) return ANCHOR_REFERENCE_MASK;
  if (Array.isArray(source)) return `[${source.map(anchorSignature).sort().join(',')}]`;
  if (isPlainObject(source)) {
    return `{${Object.keys(source)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${anchorSignature(source[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(source) ?? 'undefined';
}

function anchorsCorroboratePairing(
  bag: unknown,
  source: unknown,
  anchors: { distinguishing: number }
): boolean {
  if (!subtreeHasDynamicReference(source)) {
    if (!deepEqualJsonValue(bag, source)) return false;
    if (isDistinguishingAnchor(source)) anchors.distinguishing += 1;
    return true;
  }
  if (isDynamicReferenceString(source)) return typeof bag === 'string';
  if (isPlainObject(source)) {
    if (!isPlainObject(bag)) return false;
    // Containment, not equality: AWS adds fields. Never skip a source key the bag lacks; that
    // fabricates pairings.
    const sourceKeys = Object.keys(source);
    return sourceKeys.every(
      (k) => Object.hasOwn(bag, k) && anchorsCorroboratePairing(bag[k], source[k], anchors)
    );
  }
  if (Array.isArray(source)) {
    if (!Array.isArray(bag) || bag.length !== source.length) return false;
    return source.every((item, i) => anchorsCorroboratePairing(bag[i], item, anchors));
  }
  return false;
}

/**
 * Keep all three gates: per-element anchors, evidence for each reference element (only bare leaves
 * use the frame), and unique signatures.
 */
export function unkeyedArrayPairsByAnchors(
  bag: readonly unknown[],
  source: readonly unknown[]
): boolean {
  if (bag.length !== source.length) return false;
  // Nothing else can stand there, as at a scalar member.
  if (source.length === 1 && isDynamicReferenceString(source[0])) return typeof bag[0] === 'string';

  const distinguishingPerElement: number[] = [];
  for (const [i, item] of source.entries()) {
    const anchors = { distinguishing: 0 };
    if (!anchorsCorroboratePairing(bag[i], item, anchors)) return false;
    distinguishingPerElement.push(anchors.distinguishing);
  }

  const frameDistinguishing = source.reduce<number>(
    (total, item, i) =>
      subtreeHasDynamicReference(item) ? total : total + distinguishingPerElement[i]!,
    0
  );

  const signatures = new Set<string>();
  for (const [i, item] of source.entries()) {
    if (!subtreeHasDynamicReference(item)) continue;

    const signature = anchorSignature(item);
    if (signatures.has(signature)) return false;
    signatures.add(signature);

    if (distinguishingPerElement[i]! > 0) continue;
    if (!isDynamicReferenceString(item) || frameDistinguishing === 0) return false;
  }
  return true;
}

/**
 * Symbols, not value equality: a pass may decide on the value already there, and no JSON value can
 * impersonate a symbol.
 */
export const POSITION_DECIDED = Symbol('position decided by a position pass');

export const POSITION_UNCERTIFIED = Symbol('position refused by a position pass');

export interface DerivedNeedleCollector {
  readonly needles: Map<string, string>;
  readonly poisoned: Set<string>;
  readonly inferred: Set<string>;
}

function learnNeedle(
  collector: DerivedNeedleCollector,
  plaintext: string,
  expression: string
): void {
  if (plaintext.length < MIN_NEEDLE_LENGTH) return;
  if (collector.poisoned.has(plaintext)) return;
  // A plaintext claimed by two different expressions must be poisoned below; keep that arm.
  if (expressionSecretIsInferred(expression)) collector.inferred.add(plaintext);
  const already = collector.needles.get(plaintext);
  if (already === undefined) {
    collector.needles.set(plaintext, expression);
    return;
  }
  if (already === expression) return;
  collector.needles.delete(plaintext);
  collector.poisoned.add(plaintext);
}

/** `{{resolve:ssm:` does not prefix-match `{{resolve:ssm-secure:`; list both. */
const SECRET_BEARING_REFERENCE_PREFIXES = [
  '{{resolve:secretsmanager:',
  '{{resolve:ssm-secure:',
  '{{resolve:ssm:',
] as const;

export function spanNamesResolvableService(token: string): boolean {
  return SECRET_BEARING_REFERENCE_PREFIXES.some((prefix) => token.startsWith(prefix));
}

/**
 * Also scan from each resolvable opener: a real reference nested in an unresolvable outer span
 * must stay protected.
 */
export function resolvableReferenceSpans(
  value: string,
  vouchedExpressions: ReadonlySet<string>
): Array<{ start: number; end: number }> {
  const spans = dynamicReferenceSpans(value).filter((span) =>
    spanNamesResolvableService(value.slice(span.start, span.end))
  );
  const starts = new Set(spans.map((span) => span.start));
  for (const prefix of SECRET_BEARING_REFERENCE_PREFIXES) {
    for (let at = value.indexOf(prefix); at >= 0; at = value.indexOf(prefix, at + 1)) {
      if (starts.has(at)) continue;
      // `exec` mutates the shared pattern's lastIndex; reset it right after.
      DYNAMIC_REFERENCE_TOKEN_SCAN.lastIndex = at;
      const match = DYNAMIC_REFERENCE_TOKEN_SCAN.exec(value);
      DYNAMIC_REFERENCE_TOKEN_SCAN.lastIndex = 0;
      if (match?.index !== at) continue;
      const end = at + match[0].length;
      // Protect only nested tokens in the pass's own map; any other may embed secret plaintext.
      if (!vouchedExpressions.has(value.slice(at, end))) continue;
      spans.push({ start: at, end });
      starts.add(at);
    }
  }
  return spans;
}

/** Allowlist, so a newly added prefix defaults to inferred (the narrower whole-value rewrite). */
export const SPELLED_SECRET_REFERENCE_PREFIXES = [
  '{{resolve:secretsmanager:',
  '{{resolve:ssm-secure:',
] as const;

/**
 * Bare ssm stays inferred even with a recorded secret verdict: verdicts are process-wide and can
 * be wrong in another region.
 */
function expressionSecretIsInferred(expression: string): boolean {
  return !SPELLED_SECRET_REFERENCE_PREFIXES.some((prefix) => expression.startsWith(prefix));
}

function expressionMaySeedANeedle(expression: string): boolean {
  return (
    isRecordedSecretExpression(expression) ||
    SECRET_BEARING_REFERENCE_PREFIXES.some((prefix) => expression.startsWith(prefix))
  );
}

export function learnWholeTokenNeedle(
  collector: DerivedNeedleCollector,
  bag: string,
  source: string
): void {
  if (isSingleDynamicReferenceToken(bag)) return;
  if (!expressionMaySeedANeedle(source)) return;
  learnNeedle(collector, bag, source);
}

export function learnMixedLeafNeedle(
  collector: DerivedNeedleCollector,
  bag: string,
  source: string
): void {
  const frame = singleSpanFrame(bag, source);
  if (frame === undefined) return;
  // Pair with the token, never the whole leaf: the needle is written over fields that hold only
  // the secret.
  const { token, middle: plaintext } = frame;
  if (!expressionMaySeedANeedle(token)) return;
  learnNeedle(collector, plaintext, token);
}

function asChild(marks: unknown, key: string): unknown {
  return isPlainObject(marks) && hasPlainPrototype(marks) ? marks[key] : undefined;
}

function asIndex(marks: unknown, index: number): unknown {
  return Array.isArray(marks) ? marks[index] : undefined;
}

/**
 * Merge, don't reorder: scanning before the position passes under-redacts; scanning their output
 * fabricates baseline content.
 */
export function preferPositionDecisions(
  scanned: unknown,
  refused: unknown,
  bag: unknown,
  marks: unknown,
  inferred: RecordedSecretValues
): unknown {
  // isPlainObject admits Date, so hasPlainPrototype is needed or a Date is rebuilt as {}.
  if (
    isPlainObject(bag) &&
    hasPlainPrototype(bag) &&
    isPlainObject(refused) &&
    isPlainObject(scanned)
  ) {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(refused)) {
      out[k] = preferPositionDecisions(scanned[k], v, bag[k], asChild(marks, k), inferred);
    }
    return out;
  }
  if (
    Array.isArray(bag) &&
    Array.isArray(refused) &&
    Array.isArray(scanned) &&
    refused.length === bag.length &&
    scanned.length === bag.length
  ) {
    return refused.map((item, i) =>
      preferPositionDecisions(scanned[i], item, bag[i], asIndex(marks, i), inferred)
    );
  }
  if (typeof bag !== 'string' || marks === POSITION_DECIDED) return refused;
  const scanDecision = scanned === bag ? (inferred.get(bag) ?? scanned) : scanned;
  // A refused leaf may be reclaimed only by a single whole token; a partial needle rewrite would
  // publish the rest of the decrypted string.
  if (
    marks === POSITION_UNCERTIFIED &&
    !(typeof scanDecision === 'string' && isSingleDynamicReferenceToken(scanDecision))
  ) {
    return refused;
  }
  return scanDecision;
}

interface DerivedNeedles {
  readonly certain: RecordedSecretValues;
  readonly inferred: RecordedSecretValues;
}

/**
 * Derive only when `secrets` is empty: cross-stack WeakMaps are keyed by the map instance, so
 * passing another Map loses associations.
 */
export function deriveReadbackNeedles(
  bag: unknown,
  source: unknown,
  secrets: RecordedSecretValues,
  rules: PathSourceRules
): DerivedNeedles | undefined {
  if (!isReadbackProjectedFromState(rules)) return undefined;
  if (secrets.size > 0) return undefined;
  if (!subtreeHasDynamicReference(source)) return undefined;
  const collector: DerivedNeedleCollector = {
    needles: new Map(),
    poisoned: new Set(),
    inferred: new Set(),
  };
  // Must read the raw bag: after the position passes, the certified leaves hold expressions, not
  // plaintexts.
  refuseUncertifiedReadbackPositions(
    bag,
    source,
    secrets,
    false,
    collector,
    undefined,
    rules.listKeys
  );
  if (collector.needles.size === 0) return undefined;
  const certain = new Map<string, string>();
  const inferred = new Map<string, string>();
  for (const [plaintext, expression] of collector.needles) {
    (collector.inferred.has(plaintext) ? inferred : certain).set(plaintext, expression);
  }
  return { certain, inferred };
}
