import { DYNAMIC_REFERENCE_INNER_CHAR, escapeRegExp } from '../rules.js';
import type { RecordedSecretValues } from '../pairs.js';
import { recordedSecretExpressions } from '../mask-only.js';
import { plaintextIndexOf } from '../certified-positions.js';
import { keptJoinParts } from '../resolver-outcomes.js';

/**
 * Excludes `}` so a wildcard cannot cross a token's terminator; zero-or-more since a part may
 * resolve to ''.
 */
const SKELETON_WILDCARD = `${DYNAMIC_REFERENCE_INNER_CHAR}*`;

/**
 * Failed matches are exponential in wildcard count, even literal-separated, and hang the deploy
 * before state is written.
 */
const MAX_SKELETON_WILDCARDS = 3;

/** Over this length refuse the whole pass: skipping one candidate could hide a second match. */
export const MAX_SKELETON_CANDIDATE_LENGTH = 512;

/**
 * Collapsing adjacent wildcards prevents catastrophic backtracking; empty segments are dropped so
 * they can't defeat it.
 */
function joinSkeletonSegments(segments: readonly string[]): string | undefined {
  const out: string[] = [];
  let wildcards = 0;
  for (const segment of segments) {
    if (segment === '') continue;
    if (segment === SKELETON_WILDCARD) {
      if (out[out.length - 1] === SKELETON_WILDCARD) continue;
      wildcards += 1;
      if (wildcards > MAX_SKELETON_WILDCARDS) return undefined;
    }
    out.push(segment);
  }
  return out.join('');
}

export function intrinsicSkeletonPattern(
  source: Record<string, unknown>,
  secrets?: RecordedSecretValues
): RegExp | undefined {
  const segments = intrinsicSkeletonSegments(source, secrets);
  if (segments === undefined) return undefined;
  return anchoredSkeletonPattern(segments);
}

export function anchoredSkeletonPattern(
  segments: ReadonlyArray<string | typeof UNKNOWN_PART>
): RegExp | undefined {
  // No candidate is this long, and a RegExp of some 32,000 characters throws.
  const literal = segments.reduce((sum, s) => sum + (s === UNKNOWN_PART ? 0 : s.length), 0);
  if (literal > MAX_SKELETON_CANDIDATE_LENGTH) return undefined;
  const body = joinSkeletonSegments(
    segments.map((segment) =>
      segment === UNKNOWN_PART ? SKELETON_WILDCARD : escapeRegExp(segment)
    )
  );
  return body === undefined ? undefined : new RegExp(`^${body}$`);
}

export const UNKNOWN_PART = Symbol('unknown intrinsic part');

/**
 * Must not be `}`, so it reads as token inner text; a source whose literal text contains NUL must
 * be refused.
 */
export const UNKNOWN_PART_PLACEHOLDER = '\u0000';

export function joinPartLiteralText(part: unknown): string | undefined {
  if (typeof part === 'string') return part;
  if (typeof part === 'number' || typeof part === 'boolean') return String(part);
  return undefined;
}

export function intrinsicSkeletonSegments(
  source: Record<string, unknown>,
  secrets?: RecordedSecretValues
): Array<string | typeof UNKNOWN_PART> | undefined {
  const keys = Object.keys(source);
  if (keys.length !== 1) return undefined;
  const key = keys[0]!;

  if (key === 'Fn::Join') {
    const args = source[key];
    if (!Array.isArray(args) || args.length !== 2) return undefined;
    const [delimiter, parts] = args as [unknown, unknown];
    if (typeof delimiter !== 'string' || !Array.isArray(parts)) return undefined;
    const segments: Array<string | typeof UNKNOWN_PART> = [];
    keptJoinParts(secrets, parts).forEach((part, index) => {
      if (index > 0) segments.push(delimiter);
      segments.push(joinPartLiteralText(part) ?? UNKNOWN_PART);
    });
    return segments;
  }

  if (key === 'Fn::Sub') {
    const args = source[key];
    const template = typeof args === 'string' ? args : Array.isArray(args) ? args[0] : undefined;
    if (typeof template !== 'string') return undefined;
    const segments: Array<string | typeof UNKNOWN_PART> = [];
    let cursor = 0;
    const variable = /\$\{([^}]*)\}/g;
    let hit: RegExpExecArray | null;
    while ((hit = variable.exec(template)) !== null) {
      segments.push(template.slice(cursor, hit.index));
      const inner = hit[1]!;
      // `${!Foo}` is CloudFormation's escape for a literal `${Foo}`.
      segments.push(inner.startsWith('!') ? `\${${inner.slice(1)}}` : UNKNOWN_PART);
      cursor = hit.index + hit[0].length;
    }
    segments.push(template.slice(cursor));
    return segments;
  }

  return undefined;
}

export function positionByIntrinsicSkeleton(
  bag: string,
  source: Record<string, unknown>,
  secrets: RecordedSecretValues,
  secretExpressions: ReadonlySet<string>
): string | undefined {
  if (bag === '' || !secrets.has(bag)) return undefined;

  const pattern = intrinsicSkeletonPattern(source, secrets);
  if (!pattern) return undefined;

  const plaintextOf = plaintextIndexOf(secrets);

  let matched: string | undefined;
  for (const candidate of new Set([...secretExpressions, ...recordedSecretExpressions])) {
    if (candidate.length > MAX_SKELETON_CANDIDATE_LENGTH) return undefined;
    if (!pattern.test(candidate)) continue;
    const recordedPlaintext = plaintextOf.get(candidate);
    if (recordedPlaintext !== undefined && recordedPlaintext !== bag) continue;
    if (matched !== undefined) return undefined;
    matched = candidate;
  }
  return matched;
}
