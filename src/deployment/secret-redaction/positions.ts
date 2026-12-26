import { type RecordedSecretValues, resolvedPlaintextOf, resolvedExpressionsOf } from './pairs.js';
import { recordedSecretExpressions } from './mask-only.js';
import { plaintextIndexOf } from './certified-positions.js';
import {
  anchoredSkeletonPattern,
  intrinsicSkeletonSegments,
  MAX_SKELETON_CANDIDATE_LENGTH,
  UNKNOWN_PART,
  UNKNOWN_PART_PLACEHOLDER,
} from './positions/skeleton.js';
import { singleSpanFrame, writeFramedTokenWithinScanBound } from './positions/spans.js';

export {
  intrinsicSkeletonPattern,
  UNKNOWN_PART,
  UNKNOWN_PART_PLACEHOLDER,
  joinPartLiteralText,
  intrinsicSkeletonSegments,
  positionByIntrinsicSkeleton,
} from './positions/skeleton.js';
export {
  singleSpanFrame,
  positionByEmbeddedSpan,
  renderedTokenOf,
  rendersLiteralTo,
  literalTextHoldsSubFloorSecret,
  certifiesRenderedLiteral,
  mixedLiteralAnswered,
  withLegacyMixedScan,
} from './positions/spans.js';

export function positionByIntrinsicFrame(
  bag: string,
  source: Record<string, unknown>,
  secrets: RecordedSecretValues,
  secretExpressions: ReadonlySet<string>,
  bagIsSameGeneration: boolean
): string | undefined {
  const segments = intrinsicSkeletonSegments(source, secrets);
  if (segments === undefined) return undefined;
  if (segments.some((s) => s !== UNKNOWN_PART && s.includes(UNKNOWN_PART_PLACEHOLDER))) {
    return undefined;
  }
  const rendered = segments
    .map((s) => (s === UNKNOWN_PART ? UNKNOWN_PART_PLACEHOLDER : s))
    .join('');
  const frame = singleSpanFrame(bag, rendered);
  if (frame === undefined) return undefined;
  const { token, prefix, suffix, middle } = frame;
  if (prefix.includes(UNKNOWN_PART_PLACEHOLDER) || suffix.includes(UNKNOWN_PART_PLACEHOLDER)) {
    return undefined;
  }
  const pattern = anchoredSkeletonPattern(
    token
      .split(UNKNOWN_PART_PLACEHOLDER)
      .flatMap((literal, i) => (i === 0 ? [literal] : [UNKNOWN_PART, literal]))
  );
  if (pattern === undefined) return undefined;

  const plaintextOf = plaintextIndexOf(secrets);
  let matched: string | undefined;
  // Include the pair table: a collapsed or unpinned token is absent elsewhere, and a sibling's
  // expression would win.
  for (const candidate of new Set([
    ...secretExpressions,
    ...recordedSecretExpressions,
    ...resolvedExpressionsOf(secrets),
  ])) {
    if (candidate.length > MAX_SKELETON_CANDIDATE_LENGTH) return undefined;
    if (!pattern.test(candidate)) continue;
    const recordedPlaintext = plaintextOf.get(candidate);
    if (recordedPlaintext !== undefined && recordedPlaintext !== middle) continue;
    if (matched !== undefined) return undefined;
    matched = candidate;
  }
  if (matched === undefined || resolvedPlaintextOf(secrets, matched) !== middle) {
    return undefined;
  }
  return writeFramedTokenWithinScanBound(
    bag,
    secrets,
    { token: matched, prefix, suffix, middle },
    bagIsSameGeneration
  );
}
