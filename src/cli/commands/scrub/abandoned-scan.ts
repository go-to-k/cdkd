import { DynamicReferenceRegionAmbiguousError } from '../../../utils/error-handler.js';
import { verboseAwareText } from '../../../utils/aws-failure-text.js';
import {
  carriesDynamicReference,
  carriesFetchableDynamicReference,
  isNamelessDynamicReferenceError,
  type AbandonedResolution,
} from '../../../deployment/intrinsic-function-resolver.js';
import {
  errorCauseChain,
  maskSecretsInText,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import {
  STACK_REF_MAX_CODE_POINTS,
  displayIdent,
  displaySafe,
} from '../../../utils/display-safe.js';

/**
 * Scrub's per-resource resolution catches must re-raise this, or scrub reports clean over
 * plaintext; walk the cause chain because resolver.resolve wraps errors.
 */
export function isRegionAmbiguousRefusal(err: unknown): boolean {
  return (
    err instanceof Error &&
    errorCauseChain(err).some((link) => link instanceof DynamicReferenceRegionAmbiguousError)
  );
}

/**
 * A nameless {{resolve:...}} reference must refuse, not be a best-effort miss, or scrub reports
 * the run clean.
 */
export function isNamelessDynamicReferenceFailure(err: unknown): boolean {
  return isNamelessDynamicReferenceError(err);
}

/**
 * Mask BEFORE bounding: displayIdent's escaping and cut would stop a recorded plaintext from
 * matching.
 */
export function maskedIdent(value: string, secrets: RecordedSecretValues): string {
  return displayIdent(maskSecretsInText(value, secrets));
}

/** Withhold any name with whitespace: a wrapped line could forge a labelled command row. */
export function proseName(logged: string, what: string, opts?: { maxCodePoints?: number }): string {
  return proseWithholds(logged)
    ? `(${what} withheld: it holds whitespace or a character outside printable ASCII)`
    : displayIdent(logged, opts);
}

export function proseWithholds(logged: string): boolean {
  return /\s/.test(displaySafe(logged, { asciiOnly: true }));
}

export interface CrossStackReadOrigin {
  readonly text: string;
  readonly prose: string;
}

export function crossStackReadOrigin(
  label: string,
  what: string,
  name: string,
  secrets: RecordedSecretValues
): CrossStackReadOrigin {
  const logged = maskSecretsInText(name, secrets);
  return { text: `${label} ${displayIdent(logged)}`, prose: `${label} ${proseName(logged, what)}` };
}

export function proseStackName(logged: string): string {
  return proseName(logged, 'stack name', { maxCodePoints: STACK_REF_MAX_CODE_POINTS });
}

/** Omit the cause here: a resolver error can echo a foreign plaintext. */
export function abandonedScanWarning(subject: string, verdict: 'count' | 'warn'): string {
  return verdict === 'count'
    ? `The {{resolve:...}} scan of ${subject} was ABANDONED — this record is NOT certified clean.`
    : `The {{resolve:...}} scan of ${subject} was cut short by a TEMPLATE problem — this record is NOT certified clean.`;
}

export function abandonedScanStackNote(verdict: 'count' | 'warn', scans: number): string {
  const subject = `${scans} abandoned scan(s) above`;
  return verdict === 'count'
    ? `${subject}: the resolver stops at the first {{resolve:...}} token it cannot fetch, so ` +
        `any secret after it in the same value recorded no needle and could not be rewritten. ` +
        verboseAwareText(
          'Re-run with --verbose for the cause of each.',
          'The cause of each is in the debug output above.'
        )
    : `${subject}: the scan stopped on something cdkd scrub cannot resolve with template ` +
        `defaults alone — an unresolvable Ref or Fn::GetAtt, a parameter with no Default, or a ` +
        `reference whose own argument still holds an unsubstituted \${...}. These do NOT fail ` +
        `--fail, because scrub takes no --parameters and a gate failure here could not be ` +
        `cleared. Give the parameter a Default, or resolve the reference, to let scrub certify ` +
        `these records; otherwise accept that it cannot.`;
}

/**
 * Test order matters: only "holds no dynamic reference" may return silent; the other tests decide
 * the exit code, never visibility.
 */
export function abandonedScanVerdict(source: unknown, err: unknown): 'count' | 'warn' | 'silent' {
  if (!carriesDynamicReference(source)) return 'silent';
  if (isTemplateShapeResolutionFailure(err) || !carriesFetchableDynamicReference(source)) {
    return 'warn';
  }
  return 'count';
}

/**
 * Check 'placeholder' before the template-shape and fetchable tests: they could downgrade it to
 * warn and leave an unresolved reference ungated.
 */
function abandonedUnitVerdict(entry: AbandonedResolution): 'count' | 'warn' | 'silent' {
  if (!entry.carriedDynamicReference) return 'silent';
  if (entry.unit === 'placeholder') return 'count';
  if (isTemplateShapeResolutionFailure(entry.error) || !entry.carriedFetchableReference) {
    return 'warn';
  }
  return 'count';
}

export function foldAbandonedUnitVerdict(
  entries: readonly AbandonedResolution[]
): 'count' | 'warn' | 'silent' {
  const RANK = { silent: 0, warn: 1, count: 2 } as const;
  let worst: 'count' | 'warn' | 'silent' = 'silent';
  for (const entry of entries) {
    const verdict = abandonedUnitVerdict(entry);
    if (RANK[verdict] > RANK[worst]) worst = verdict;
  }
  return worst;
}

function isTemplateShapeResolutionFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return TEMPLATE_SHAPE_FAILURE_PATTERNS.some((pattern) => pattern.test(err.message));
}

/**
 * Keep anchored (a bare "Parameter " also matches AWS ParameterNotFound) and in sync with the
 * resolver's throw messages.
 */
const TEMPLATE_SHAPE_FAILURE_PATTERNS = [
  /^Ref \S+ not found$/,
  /^Resource \S+ not found for Fn::GetAtt$/,
  /^Parameter \S+ is required but no value was provided/,
] as const;
