import {
  isSingleDynamicReferenceToken,
  isDynamicReferenceString,
  type PathSourceRules,
  TEMPLATE_DERIVED_RULES,
  buildNeedleRegex,
} from './rules.js';
import { flattenDerivedSecretText } from './derived-secret-leaves.js';
import {
  spanNamesResolvableService,
  deriveReadbackNeedles,
  preferPositionDecisions,
  resolvableReferenceSpans,
} from './anchors.js';
import { SECRET_MASK, type RecordedSecretValues } from './pairs.js';
import { redactForState } from './context.js';
import { redactByPath, isReadbackProjectedFromState, isOrdinaryDate } from './redact-path.js';
import {
  cutsContainmentNeedle,
  flattenEmbeddedNoEchoLeaves,
  recordedExpressionsOf,
  substringNeedlesOf,
  isStrictlyInsideASpan,
} from './fresh-noecho.js';
import { refuseUncertifiedReadbackPositions } from './readback-certification.js';
import { withReferenceCopiesMasked } from './list-content-pairing.js';
import { physicalNameCopiesOf, physicalNameSpans } from './physical-name-copies.js';

export function redactSecretsForState<T>(
  bag: T,
  secrets: RecordedSecretValues,
  source?: unknown,
  rules: PathSourceRules = TEMPLATE_DERIVED_RULES,
  bagIsSameGeneration = false
): T {
  return flattenDerivedSecretText(
    flattenEmbeddedNoEchoLeaves(
      redactSecretsForStatePasses(bag, secrets, source, rules, bagIsSameGeneration),
      secrets
    ),
    secrets
  );
}

function redactSecretsForStatePasses<T>(
  bag: T,
  secrets: RecordedSecretValues,
  source: unknown,
  rules: PathSourceRules,
  bagIsSameGeneration: boolean
): T {
  if (secrets.size === 0 && source === undefined) return bag;
  if (source !== undefined) {
    const failClosed = rules.failClosedOnUncertifiedPositions === true;
    if (failClosed && isReadbackProjectedFromState(rules)) {
      bag = withReferenceCopiesMasked(bag, source, rules.listKeys) as T;
    }
    // Derived needles must not feed redactByPath: a rewritten anchor un-certifies array pairing
    // and leaks plaintext. Merge them afterwards.
    const positioned = redactByPath(
      bag,
      source,
      secrets,
      rules,
      recordedExpressionsOf(secrets),
      bagIsSameGeneration
    );
    if (!isReadbackProjectedFromState(rules)) return positioned as T;
    // Pass `secrets`, never the derived map: a non-empty map marks ssm mixed leaves as public and
    // would persist a decrypted SecureString.
    const refused = refuseUncertifiedReadbackPositions(
      positioned,
      source,
      secrets,
      failClosed,
      undefined,
      undefined,
      rules.listKeys
    );
    const derived = deriveReadbackNeedles(bag, source, secrets, rules);
    if (derived === undefined) return refused as T;
    const marks = refuseUncertifiedReadbackPositions(
      positioned,
      source,
      secrets,
      failClosed,
      undefined,
      true,
      rules.listKeys
    );
    return preferPositionDecisions(
      redactForState(bag, { provenance: 'value-scan', secrets: derived.certain }),
      refused,
      bag,
      marks,
      derived.inferred
    ) as T;
  }
  const regex = buildNeedleRegex(substringNeedlesOf(secrets));
  const wholeValueExpr = (s: string): string | undefined => (s === '' ? undefined : secrets.get(s));
  const physicalNames = physicalNameCopiesOf.get(secrets);

  let vouched: Set<string> | undefined;
  const vouchedExpressions = (): ReadonlySet<string> => (vouched ??= new Set(secrets.values()));
  const expressionFor = (match: string): string => {
    // A miss must mask, never return the match: fail toward redaction.
    return secrets.get(match) ?? SECRET_MASK;
  };
  // Spare matches strictly inside a resolvable {{resolve:}} span, not ones equal to or straddling
  // it. Scan the whole leaf: splitting by span misses straddlers.
  const scanLeaf = (value: string, needles: RegExp): string => {
    const spans = isDynamicReferenceString(value)
      ? resolvableReferenceSpans(value, vouchedExpressions())
      : [];
    const names = physicalNameSpans(physicalNames, value);
    const kept = (start: number, end: number): boolean =>
      isStrictlyInsideASpan(spans, start, end) ||
      names.some((n) => n.start <= start && end <= n.end);
    if (!legacyOverlapScan.has(secrets)) {
      const matches = everyMatch(value, needles);
      const redacted = matches.filter((m) => !kept(m.start, m.end));
      if (cutsContainmentNeedle(value, secrets, redacted)) {
        overlapAnswered.add(secrets);
        return SECRET_MASK;
      }
      const overlapping = redactOverlappingMatches(value, matches, redacted, expressionFor);
      if (overlapping !== undefined) {
        overlapAnswered.add(secrets);
        return overlapping;
      }
    }
    return value.replace(needles, (match: string, offset: number) => {
      if (kept(offset, offset + match.length)) return match;
      return expressionFor(match);
    });
  };

  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') {
      if (physicalNames?.has(value) === true) return value;
      const whole = wholeValueExpr(value);
      if (whole !== undefined) return whole;
      if (isSingleDynamicReferenceToken(value) && spanNamesResolvableService(value)) return value;
      if (!regex) return value;
      regex.lastIndex = 0;
      if (!regex.test(value)) return value;
      return scanLeaf(value, regex);
    }
    if (Array.isArray(value)) {
      return value.map(walk);
    }
    if (value !== null && typeof value === 'object') {
      // Keep a Date by identity: it has no own entries, so the rebuild would turn it into {}.
      if (isOrdinaryDate(value)) {
        const persisted = value.toJSON();
        if (typeof persisted !== 'string') return value;
        const scanned = walk(persisted);
        return scanned === persisted ? value : scanned;
      }
      // Null prototype so an own `__proto__` key lands as data.
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = walk(v);
      }
      return out;
    }
    return value;
  };

  return walk(bag) as T;
}

const legacyOverlapScan = new WeakSet<RecordedSecretValues>();
const overlapAnswered = new WeakSet<RecordedSecretValues>();

export function overlapRuleAnswered(secrets: RecordedSecretValues): boolean {
  return overlapAnswered.has(secrets);
}

/**
 * The legacy walk's output can hold plaintext: use it only as a comparison key, never persist or
 * print it.
 */
export function withLegacyOverlapScan<T>(secrets: RecordedSecretValues, run: () => T): T {
  if (legacyOverlapScan.has(secrets)) return run();
  legacyOverlapScan.add(secrets);
  try {
    return run();
  } finally {
    legacyOverlapScan.delete(secrets);
  }
}

export function differingStringLeaves(
  legacy: unknown,
  current: unknown,
  out: Array<readonly [string, string]> = []
): Array<readonly [string, string]> {
  if (typeof legacy === 'string' && typeof current === 'string') {
    if (legacy !== current) out.push([legacy, current]);
    return out;
  }
  if (Array.isArray(legacy) && Array.isArray(current) && legacy.length === current.length) {
    legacy.forEach((item, i) => differingStringLeaves(item, current[i], out));
    return out;
  }
  if (
    legacy !== null &&
    current !== null &&
    typeof legacy === 'object' &&
    typeof current === 'object' &&
    !Array.isArray(legacy) &&
    !Array.isArray(current)
  ) {
    const c = current as Record<string, unknown>;
    for (const [key, value] of Object.entries(legacy as Record<string, unknown>)) {
      if (Object.hasOwn(c, key)) differingStringLeaves(value, c[key], out);
    }
  }
  return out;
}

/**
 * A masked spelling cannot tell a rotated value apart, so repairing from it would take today's
 * form with no send.
 */
export function legacyLeavesWithoutMask(legacy: unknown): unknown {
  if (typeof legacy === 'string') return legacy.includes(SECRET_MASK) ? undefined : legacy;
  if (Array.isArray(legacy)) return legacy.map(legacyLeavesWithoutMask);
  if (legacy !== null && typeof legacy === 'object') {
    const out = Object.create(null) as Record<string, unknown>;
    for (const [key, value] of Object.entries(legacy as Record<string, unknown>)) {
      out[key] = legacyLeavesWithoutMask(value);
    }
    return out;
  }
  return legacy;
}

/** Never repair a stored `***`: it identifies no value, and rewriting it could hide a real edit. */
export function legacyReferenceLeavesOnly(legacy: unknown): unknown {
  if (typeof legacy === 'string') return legacy.includes('{{resolve:') ? legacy : undefined;
  if (Array.isArray(legacy)) return legacy.map(legacyReferenceLeavesOnly);
  if (legacy !== null && typeof legacy === 'object') {
    const out = Object.create(null) as Record<string, unknown>;
    for (const [key, value] of Object.entries(legacy as Record<string, unknown>)) {
      out[key] = legacyReferenceLeavesOnly(value);
    }
    return out;
  }
  return legacy;
}

export function replaceWholeLeaves(
  value: unknown,
  pairs: ReadonlyArray<readonly [string, string]>
): unknown {
  if (pairs.length === 0) return value;
  if (typeof value === 'string') {
    const hit = pairs.find(([legacy]) => legacy === value);
    return hit === undefined ? value : hit[1];
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = replaceWholeLeaves(item, pairs);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  if (value !== null && typeof value === 'object') {
    let out: Record<string, unknown> | undefined;
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const next = replaceWholeLeaves(item, pairs);
      if (next !== item) {
        out ??= Object.assign(
          Object.create(null) as Record<string, unknown>,
          value as Record<string, unknown>
        );
        out[key] = next;
      }
    }
    return out ?? value;
  }
  return value;
}

type MatchSpan = { start: number; end: number };

function everyMatch(value: string, needles: RegExp): MatchSpan[] {
  const matches: MatchSpan[] = [];
  needles.lastIndex = 0;
  for (let m = needles.exec(value); m !== null; m = needles.exec(value)) {
    matches.push({ start: m.index, end: m.index + m[0].length });
    needles.lastIndex = m.index + 1;
  }
  needles.lastIndex = 0;
  return matches;
}

/**
 * Never mask inline: `***` cannot be told from a literal, so drift --revert or rollback would send
 * the corrupted string to AWS.
 */
function redactOverlappingMatches(
  value: string,
  matches: readonly MatchSpan[],
  redacted: readonly MatchSpan[],
  expressionFor: (match: string) => string
): string | undefined {
  let reach = 0;
  let overlap = false;
  for (const m of matches) {
    if (m.start < reach) overlap = true;
    reach = Math.max(reach, m.end);
  }
  if (!overlap) return undefined;
  let out = '';
  let cursor = 0;
  for (let i = 0; i < redacted.length;) {
    let end = redacted[i]!.end;
    let j = i + 1;
    for (; j < redacted.length && redacted[j]!.start < end; j++) {
      end = Math.max(end, redacted[j]!.end);
    }
    const cluster = redacted.slice(i, j);
    out += value.slice(cursor, cluster[0]!.start);
    for (let at = cluster[0]!.start; at < end;) {
      const tile = cluster.find((m) => m.start === at);
      if (tile === undefined) return SECRET_MASK;
      out += expressionFor(value.slice(tile.start, tile.end));
      at = tile.end;
    }
    cursor = end;
    i = j;
  }
  return out + value.slice(cursor);
}

export type { ScrubGenerationClaims } from './redact-state/scrub-record.js';
export {
  scrubResourceRecord,
  withoutPhysicalNameCopies,
  withPhysicalNameCopies,
  repairPhysicalNameCopyLeaves,
  embeddedPhysicalNameRewrites,
  replaceEmbeddedPhysicalNameRewrites,
  repairEmbeddedPhysicalNamesTowards,
} from './redact-state/scrub-record.js';
