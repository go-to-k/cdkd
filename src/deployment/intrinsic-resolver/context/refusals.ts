import { IntrinsicResolutionRefusalError } from '../../../utils/error-handler.js';
import { dynamicReferenceTokens, errorCauseChain } from '../../secret-redaction.js';

export const NESTED_STACK_RESOURCE_TYPE = 'AWS::CloudFormation::Stack';
export const NESTED_STACK_OUTPUT_ATTRIBUTE_PREFIX = 'Outputs.';
export const NESTED_STACK_LOCAL_ARN = /^arn:cdkd-local:([a-z0-9-]+):[^:]*:nested-stack\//i;

export function nestedStackChildRegionFromLocalArn(
  physicalId: string | undefined
): string | undefined {
  if (typeof physicalId !== 'string') return undefined;
  return NESTED_STACK_LOCAL_ARN.exec(physicalId)?.[1];
}

/**
 * Call `Number()` only on canonical decimal strings: it maps "" / null / [] to 0. Reject leading
 * zeros so `String(position)` masks like the resolved text.
 */
export function selectIndexPosition(value: unknown): number | undefined {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)
        ? Number(value)
        : undefined;
  return n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

export interface AbandonedResolution {
  readonly unit: 'token' | 'key' | 'placeholder';
  /** For `token`, the log-twin form, never the raw one, which can carry an assembled plaintext. */
  readonly subject: string;
  /** Masked at push (SDK errors echo names). Render this, never `error`. */
  readonly message: string;
  /** For classification only; never render it, as it is not guaranteed masked. */
  readonly error: unknown;
  readonly carriedDynamicReference: boolean;
  readonly carriedFetchableReference: boolean;
}

export const DYNAMIC_REFERENCE_PREFIX = 'Dynamic reference: ';

export function carriesFetchableDynamicReference(source: unknown): boolean {
  if (typeof source === 'string') {
    return dynamicReferenceTokens(source).some((token) => !token.includes('${'));
  }
  if (Array.isArray(source)) return source.some(carriesFetchableDynamicReference);
  if (source !== null && typeof source === 'object') {
    return Object.values(source as Record<string, unknown>).some(carriesFetchableDynamicReference);
  }
  return false;
}

/**
 * Deliberate refusals for broken templates: per-unit recovery must re-raise them, not record and
 * continue.
 */
export const NAMELESS_DYNAMIC_REFERENCE_MARKERS = [
  'PARAMETER_NAME is required',
  'SECRET_ID is required',
] as const;

export function isNamelessDynamicReferenceError(err: unknown): boolean {
  // Require the prefix: AWS errors echo template-built names, so a bare marker tail can appear in
  // text this repo did not write.
  if (!(err instanceof Error)) return false;
  return errorCauseChain(err).some(
    (link) =>
      link.message.includes(DYNAMIC_REFERENCE_PREFIX) &&
      NAMELESS_DYNAMIC_REFERENCE_MARKERS.some((m) => link.message.includes(m))
  );
}

export function isDeliberateResolutionRefusal(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (errorCauseChain(err).some((link) => link instanceof IntrinsicResolutionRefusalError)) {
    return true;
  }
  return isNamelessDynamicReferenceError(err);
}

/** Route on the structured fields, never by parsing `display`, which is masked and sanitized. */
export interface RedactedAttributeRead {
  readonly kind: 'ref-state-key' | 'attribute' | 'cross-stack';
  /** The record holding the mask, not the resource being provisioned. Absent for `cross-stack`. */
  readonly logicalId?: string;
  readonly key?: string;
  readonly declaredNoEcho?: true;
  /** The `{{resolve:...}}` references the record holds and cdkd could not resolve, not a mask. */
  readonly unresolvedReferences?: readonly string[];
  /** An `Fn::Split` cut one of them, so nothing can resolve it any more. */
  readonly cutReference?: true;
  readonly display: string;
  /** Another stack's record names what the value was made from, but that secret version could not be read. */
  versionUnread?: boolean;
  /** The other stack is in another account: no run of this one can supply the value. */
  crossAccount?: true;
}
