import { boundParameterText } from '../../utils/parameter-types.js';
import {
  SECRET_MASK,
  maskMatchSpans,
  carryLogOnlyValuesCarriedBy,
  isSingleDynamicReferenceToken,
  noEchoParametersReadBy,
  printingCorpusOf,
  recordLogOnlyParameterValue,
  shareLogOnlyValues,
  type NoEchoPositionSources,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import { declaresNoEcho } from '../noecho-declared.js';

export const MIN_SECRET_NEEDLE = 4;

/**
 * Must cover both sanitisers' classes (use Unicode categories, not a list). This is also the
 * printed class, so no \p{Mn}: real names use it.
 */
const SECRET_SCAN_INVISIBLES = /[\p{Cc}\p{Cf}\p{Me}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

const SECRET_DETECTION_ONLY = /\p{Mn}/gu;

/**
 * Scan both forms: compatibility folding is not closed under containment (Hangul jamo recompose),
 * so it cannot replace the mark-stripped one.
 */
function detectionForms(canonical: string): readonly [string, string] {
  return [
    canonical.normalize('NFD').replace(SECRET_DETECTION_ONLY, '').normalize('NFC'),
    canonical.normalize('NFKD').replace(SECRET_DETECTION_ONLY, '').normalize('NFKC'),
  ];
}

const DETECTION_NEEDLES = new WeakMap<
  RecordedSecretValues,
  Map<string, readonly [string, string]>
>();

function detectionNeedlesOf(
  secrets: RecordedSecretValues,
  plaintext: string,
  canonical: string
): readonly [string, string] {
  let cache = DETECTION_NEEDLES.get(secrets);
  if (cache === undefined) {
    cache = new Map();
    DETECTION_NEEDLES.set(secrets, cache);
  }
  let forms = cache.get(plaintext);
  if (forms === undefined) {
    forms = detectionForms(canonical);
    cache.set(plaintext, forms);
  }
  return forms;
}

export function canonicalForSecretScan(text: string): string {
  return secretScanHaystacks(text)[0];
}

/**
 * Test both: trimming can remove a secret's edge whitespace, and only the trimmed form catches
 * some whole-value matches.
 */
export function secretScanHaystacks(text: string): readonly [string, string] {
  const untrimmed = text.replace(SECRET_SCAN_INVISIBLES, '');
  return [untrimmed.trim(), untrimmed];
}

/**
 * Stripped but NOT trimmed: a secret's edge whitespace is part of it and can sit in the middle of
 * a longer key.
 */
export function canonicalNeedle(plaintext: string): string {
  return plaintext.replace(SECRET_SCAN_INVISIBLES, '');
}

/** Drop empty needles: splitting on '' interleaves the mask between every character. */
export function canonicalNeedles(secrets: RecordedSecretValues | undefined): RecordedSecretValues {
  const out: RecordedSecretValues = new Map();
  for (const [plaintext, expression] of secrets ?? []) {
    const needle = canonicalNeedle(plaintext);
    if (needle.length > 0) out.set(needle, expression);
  }
  return out;
}

/**
 * Whole-value match at any length; embedded only from MIN_SECRET_NEEDLE, or a short secret refuses
 * almost every name.
 */
export function secretsPresentIn(
  text: string,
  secrets: RecordedSecretValues | undefined
): RecordedSecretValues | undefined {
  if (!secrets || secrets.size === 0) return undefined;
  // Bound each arm by its own needle length (canonical, raw); a single shared floor either
  // over-matches or misses.
  const haystacks = secretScanHaystacks(text);
  // Trim and mark removal do not commute, so all three haystacks are needed, each with whole-value
  // and embedded tests.
  const [markedUntrimmed, foldedUntrimmed] = detectionForms(haystacks[1]);
  const [markedTrimmed, foldedTrimmed] = detectionForms(haystacks[0]);
  const wideHaystacks = [
    [markedUntrimmed.trim(), markedUntrimmed, markedTrimmed],
    [foldedUntrimmed.trim(), foldedUntrimmed, foldedTrimmed],
  ] as const;
  const exposure: RecordedSecretValues = new Map();
  for (const [plaintext, expression] of secrets) {
    // No empty-needle guard: when a secret and the name both canonicalise to empty, the match must
    // still refuse the name (fail-closed).
    const needle = canonicalNeedle(plaintext);
    const canonicalHit = haystacks.some(
      (haystack) =>
        haystack === needle || (needle.length >= MIN_SECRET_NEEDLE && haystack.includes(needle))
    );
    // Folded embedded match needs both needle spellings to clear the floor: folding changes length
    // (U+2177 becomes viii).
    const [markedNeedle, foldedNeedle] = detectionNeedlesOf(secrets, plaintext, needle);
    const hitIn = (wides: readonly string[], wideNeedle: string, floor: number): boolean =>
      wides.some(
        (wide) => wide === wideNeedle || (floor >= MIN_SECRET_NEEDLE && wide.includes(wideNeedle))
      );
    const wideHit =
      hitIn(wideHaystacks[0], markedNeedle, markedNeedle.length) ||
      hitIn(wideHaystacks[1], foldedNeedle, Math.min(markedNeedle.length, foldedNeedle.length));
    const rawHit = plaintext.length >= MIN_SECRET_NEEDLE && text.includes(plaintext);
    if (canonicalHit || wideHit || rawHit) exposure.set(plaintext, expression);
  }
  return exposure.size > 0 ? exposure : undefined;
}

/**
 * A resolved name becomes a state key, and redaction walks only values, so a secret in it would be
 * persisted in plaintext.
 */
export function exportNameSecretExposure(
  exportName: string,
  substitutedIntoName: RecordedSecretValues,
  recordedThisPass?: RecordedSecretValues,
  noEchoParameterValues?: RecordedSecretValues
): RecordedSecretValues | undefined {
  const exposure: RecordedSecretValues = new Map(substitutedIntoName);
  for (const [plaintext, expression] of secretsPresentIn(exportName, recordedThisPass) ?? []) {
    exposure.set(plaintext, expression);
  }
  for (const corpus of [substitutedIntoName, noEchoParameterValues]) {
    if (corpus === undefined) continue;
    for (const [plaintext, expression] of secretsPresentIn(exportName, printingCorpusOf(corpus)) ??
      []) {
      if (!exposure.has(plaintext)) exposure.set(plaintext, expression);
    }
  }
  return exposure.size > 0 ? exposure : undefined;
}

export function carriedExportAliasExposure(
  exportName: string,
  recordedThisPass: RecordedSecretValues,
  noEchoParameterValues: RecordedSecretValues | undefined
): { exposure: RecordedSecretValues; noEchoOnly: boolean } | undefined {
  const carried: RecordedSecretValues = new Map();
  shareLogOnlyValues(carried, recordedThisPass);
  const exposure = exportNameSecretExposure(
    exportName,
    carried,
    recordedThisPass,
    noEchoParameterValues
  );
  if (exposure === undefined) return undefined;
  return { exposure, noEchoOnly: isNoEchoOnlyExposure(exposure, carried, recordedThisPass) };
}

export function exportNameNoEchoParameters(
  exportName: unknown,
  sources: NoEchoPositionSources | undefined
): string[] {
  if (sources === undefined || exportName === null || typeof exportName !== 'object') return [];
  return noEchoParametersReadBy(exportName, sources);
}

export function isNoEchoOnlyExposure(
  exposure: RecordedSecretValues,
  substitutedIntoName: RecordedSecretValues,
  recordedThisPass?: RecordedSecretValues
): boolean {
  for (const plaintext of exposure.keys()) {
    if (substitutedIntoName.has(plaintext) || recordedThisPass?.has(plaintext) === true) {
      return false;
    }
  }
  return exposure.size > 0;
}

/** Seed the operator's spelling too: a Number is coerced before binding (7.978e3 binds as 7978). */
export function noEchoParameterValueSeed(
  parameters:
    | Record<string, { NoEcho?: unknown; Default?: unknown; Type?: unknown } | undefined>
    | undefined,
  values: Record<string, unknown> | undefined,
  inherited?: RecordedSecretValues,
  userParameters?: Record<string, unknown>
): RecordedSecretValues {
  const seed: RecordedSecretValues = new Map();
  if (values === undefined) return seed;
  for (const [name, value] of Object.entries(values)) {
    if (isWholeDynamicReferenceValue(value)) continue;
    if (parameters !== undefined && declaresNoEcho(parameters[name])) {
      const type = parameters[name]?.Type;
      const ssmTyped = typeof type === 'string' && type.startsWith('AWS::SSM::Parameter::Value<');
      const spelled = Object.prototype.hasOwnProperty.call(userParameters ?? {}, name)
        ? userParameters?.[name]
        : parameters[name]?.Default;
      // An operator-supplied SSM-typed value is bound without a lookup, so it is still the SSM
      // parameter name, not the secret.
      const boundIsSsmName =
        ssmTyped &&
        typeof value === 'string' &&
        (typeof spelled === 'string' || typeof spelled === 'number') &&
        value === boundParameterText(String(spelled));
      if (!boundIsSsmName) recordLogOnlyParameterValue(seed, value);
      if (
        !ssmTyped &&
        (typeof spelled === 'string' || typeof spelled === 'number') &&
        !isWholeDynamicReferenceValue(spelled)
      ) {
        recordLogOnlyParameterValue(seed, String(spelled));
      }
    }
    if (inherited !== undefined) carryLogOnlyValuesCarriedBy(inherited, seed, value);
  }
  return seed;
}

export function isWholeDynamicReferenceValue(value: unknown): boolean {
  if (typeof value === 'string') return isSingleDynamicReferenceToken(value);
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((element) => typeof element === 'string' && isSingleDynamicReferenceToken(element))
  );
}

export function stateKeySecretExposure(
  key: string,
  secrets: RecordedSecretValues
): RecordedSecretValues | undefined {
  return secretsPresentIn(key, secrets);
}

/**
 * Not maskSecretsInText: it skips short needles, but these are known to be present. Mask the union
 * so overlaps leave no tail.
 */
export function maskEveryOccurrence(text: string, exposure: RecordedSecretValues): string {
  return maskMatchSpans(
    text,
    Array.from(exposure.keys()).filter((value) => value !== ''),
    SECRET_MASK
  );
}
