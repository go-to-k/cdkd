import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { displayOnlyBagOf, maskedLookupText } from './display-taint.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { displayMasked, logOperand } from './masking-display.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { IntrinsicResolutionRefusalError } from '../../utils/error-handler.js';
import {
  type AbandonedResolution,
  LOG_TWINS_BY_PASS,
  type LogTwin,
  NESTED_STACK_OUTPUT_ATTRIBUTE_PREFIX,
  type ResolverContext,
  carriesDynamicReference,
  carriesFetchableDynamicReference,
} from './support.js';
import { markNonRetryable } from '../retryable-errors.js';
import {
  type IntrinsicLeafResolution,
  type RecordedSecretValues,
  SECRET_MASK,
  hasLogOnlyValues,
  hasMaskableValues,
  intrinsicLeafResolutionOf,
  maskRecordedSecretsInText,
  maskSecretsInText,
  recordIntrinsicLeafResolution,
  unionOfSecretBags,
} from '../secret-redaction.js';

export function maskSecretsRaw(
  resolver: IntrinsicFunctionResolver,
  text: string,
  context?: ResolverContext
): string {
  const registered = registeredLogTwin(resolver, text, context);
  const needled = maskNeedlesForLog(resolver, text, context);
  if (
    hasLogOnlyNeedles(resolver, context) ||
    hasMaskableValues(context?.printingSecrets) ||
    hasMaskableValues(context?.secretNameSink) ||
    hasMaskableValues(context?.producerCredentialSink) ||
    hasMaskableValues(displayOnlyBagOf(context))
  ) {
    const printed = maskRenderedNeedlesForLog(resolver, text, context);
    if (printed !== needled) return registered === undefined ? printed : SECRET_MASK;
  }
  if (registered === undefined) return needled;
  return needled !== text ? SECRET_MASK : registered;
}

/** @internal */
export function abandonedUnit(
  resolver: IntrinsicFunctionResolver,
  unit: AbandonedResolution['unit'],
  subject: string,
  error: unknown,
  context: ResolverContext | undefined,
  rawInput: unknown,
  /**
   * `preRedact` runs before the needle mask: an error message can echo a secret too short for the
   * needle mask.
   */
  preRedact?: (text: string) => string
): AbandonedResolution {
  const raw = describeAwsFailure(error).detail;
  return {
    unit,
    subject: displayMasked(resolver, subject, context),
    message: displayMasked(resolver, preRedact === undefined ? raw : preRedact(raw), context),
    error,
    carriedDynamicReference: carriesDynamicReference(rawInput),
    carriedFetchableReference: carriesFetchableDynamicReference(rawInput),
  };
}

export function maskNeedlesForLog(
  _resolver: IntrinsicFunctionResolver,
  text: string,
  context?: ResolverContext
): string {
  let masked = text;
  // Also a detector, so no log-only needles here. One pass over both bags, so a longer needle is
  // not cut by a shorter one.
  const union: RecordedSecretValues = new Map([
    ...(context?.inheritedSecrets ?? []),
    ...(context?.recordedSecretValues ?? []),
  ]);
  if (union.size > 0) masked = maskRecordedSecretsInText(masked, union);
  return masked;
}

export function hasLogOnlyNeedles(
  _resolver: IntrinsicFunctionResolver,
  context?: ResolverContext
): boolean {
  return (
    hasLogOnlyValues(context?.inheritedSecrets) || hasLogOnlyValues(context?.recordedSecretValues)
  );
}

export function maskPrintedNeedlesForLog(
  resolver: IntrinsicFunctionResolver,
  text: string,
  context?: ResolverContext
): string {
  return maskNeedlesOfBags(resolver, text, context);
}

/** For rendering only, never as a detector. */
export function maskRenderedNeedlesForLog(
  resolver: IntrinsicFunctionResolver,
  text: string,
  context?: ResolverContext
): string {
  return maskNeedlesOfBags(
    resolver,
    text,
    context,
    context?.printingSecrets,
    context?.secretNameSink,
    context?.producerCredentialSink,
    displayOnlyBagOf(context)
  );
}

export function maskNeedlesOfBags(
  _resolver: IntrinsicFunctionResolver,
  text: string,
  context?: ResolverContext,
  ...printing: ReadonlyArray<RecordedSecretValues | undefined>
): string {
  const union = unionOfSecretBags([
    context?.inheritedSecrets,
    context?.recordedSecretValues,
    ...printing,
  ]);
  return hasMaskableValues(union) ? maskSecretsInText(text, union) : text;
}

/** Ask only of resolution products, never template literals: the exact match has no length floor. */
export function isRecordedSecretForLog(
  _resolver: IntrinsicFunctionResolver,
  value: string,
  context?: ResolverContext
): boolean {
  return (
    context?.recordedSecretValues?.has(value) === true ||
    context?.inheritedSecrets?.has(value) === true
  );
}

/**
 * If the needle mask also changes the value itself, mask the whole line: its spans cannot be
 * merged with the twin's.
 */
export function logTwinText(
  resolver: IntrinsicFunctionResolver,
  result: string,
  twin: string,
  context?: ResolverContext
): string {
  const bothMasksFire = twin !== result && maskNeedlesForLog(resolver, result, context) !== result;
  return bothMasksFire ? SECRET_MASK : twin;
}

export function splitLogTwins(
  resolver: IntrinsicFunctionResolver,
  value: string,
  delimiter: string,
  pieces: string[],
  context: ResolverContext
): string[] {
  const sourceTwin = isRecordedSecretForLog(resolver, value, context)
    ? SECRET_MASK
    : registeredLogTwin(resolver, value, context);
  if (sourceTwin === undefined) return pieces;
  const twinPieces = sourceTwin.split(delimiter);
  // A delimiter found in `***` can make the piece counts match while pairing nothing.
  const aligned = twinPieces.length === pieces.length && !SECRET_MASK.includes(delimiter);
  return pieces.map((piece, index) => {
    const twin = logTwinText(
      resolver,
      piece,
      aligned ? (twinPieces[index] ?? SECRET_MASK) : SECRET_MASK,
      context
    );
    rememberLogTwin(resolver, context, piece, twin);
    return twin;
  });
}

export function productLogTwin(
  resolver: IntrinsicFunctionResolver,
  value: unknown,
  context: ResolverContext
): string {
  if (Array.isArray(value)) {
    return value
      .map((element: unknown) =>
        element === null || element === undefined ? '' : productLogTwin(resolver, element, context)
      )
      .join(',');
  }
  const text = String(value);
  return logTwinOfProduct(resolver, { result: text, twin: text }, context).twin;
}

/** @internal */
export function logTextOfLeaf(
  resolver: IntrinsicFunctionResolver,
  value: string,
  context?: ResolverContext
): string {
  return logTwinText(
    resolver,
    value,
    logTwinOfProduct(resolver, { result: value, twin: value }, context).twin,
    context
  );
}

/**
 * Slice from the whole name's twin; if the `Outputs.` prefix got masked the offset is wrong, so
 * print `***`.
 */
/** @internal */
export function outputNameLogText(
  resolver: IntrinsicFunctionResolver,
  attributeName: string,
  context?: ResolverContext
): string {
  if (maskedLookupText(attributeName) === SECRET_MASK) return SECRET_MASK;
  const twin = logTextOfLeaf(resolver, attributeName, context);
  return twin.startsWith(NESTED_STACK_OUTPUT_ATTRIBUTE_PREFIX)
    ? twin.slice(NESTED_STACK_OUTPUT_ATTRIBUTE_PREFIX.length)
    : SECRET_MASK;
}

/** Look up the twin by the RAW region, the string that was registered, then lowercase it. */
/** @internal */
export function regionLogText(
  resolver: IntrinsicFunctionResolver,
  rawRegion: string,
  context?: ResolverContext
): string {
  const canonical = canonicalizeRegion(rawRegion);
  const text = canonicalizeRegion(logTextOfLeaf(resolver, rawRegion, context));
  // Lowercasing can form a recorded needle that the raw value's case hid.
  return text !== canonical && maskNeedlesForLog(resolver, canonical, context) !== canonical
    ? SECRET_MASK
    : text;
}

/** @internal */
export function tokenAssembledFromSecret(
  resolver: IntrinsicFunctionResolver,
  fullMatch: string,
  tokenLogText: string,
  context: ResolverContext | undefined
): boolean {
  return (
    tokenLogText !== fullMatch || maskNeedlesForLog(resolver, fullMatch, context) !== fullMatch
  );
}

/**
 * The needle half checks `inheritedSecrets` only, else a coincidental match fails a template
 * depending on property order.
 */
/** @internal */
export function tokenAssembledForRecording(
  _resolver: IntrinsicFunctionResolver,
  fullMatch: string,
  tokenLogText: string,
  context: ResolverContext | undefined
): boolean {
  if (tokenLogText !== fullMatch) return true;
  const inherited = context?.inheritedSecrets;
  return (
    inherited !== undefined &&
    inherited.size > 0 &&
    maskRecordedSecretsInText(fullMatch, inherited) !== fullMatch
  );
}

/**
 * Call before recording or caching: the assembled token would carry its inner secret into
 * state.json. The caller, not this function, exempts persisted text.
 */
/** @internal */
export function refuseSecretAssembledReference(
  resolver: IntrinsicFunctionResolver,
  fullMatch: string,
  tokenLogText: string,
  context: ResolverContext | undefined
): void {
  if (!tokenAssembledForRecording(resolver, fullMatch, tokenLogText, context)) return;
  throw markNonRetryable(
    new IntrinsicResolutionRefusalError(
      `Refusing to resolve ${logOperand(resolver, tokenLogText, context, { render: 'plain' })}: the reference was ` +
        `assembled from a secret value and resolves to a secret, so recording it would write ` +
        `that value into state inside the reference. Build the reference name from non-secret values.`
    )
  );
}

/** @internal */
export function straddleSafeTwin(
  resolver: IntrinsicFunctionResolver,
  raw: string,
  twin: string,
  context?: ResolverContext
): string {
  if (twin === raw) return twin;
  const needled = maskNeedlesForLog(resolver, raw, context);
  if (needled === raw) return twin;
  return needled === twin ? twin : SECRET_MASK;
}

/** Register nothing here: the log-twin registry also decides what `Fn::Base64` persists. */
/** @internal */
export function dynamicReferenceNameLogText(
  resolver: IntrinsicFunctionResolver,
  inner: string,
  tokenTwin: string,
  context?: ResolverContext
): (name: string) => string {
  const twinPieces = tokenTwin.slice('{{resolve:'.length, -'}}'.length).split(':');
  const pieces = inner.split(':');
  if (twinPieces.length !== pieces.length) return () => SECRET_MASK;
  return (name) => {
    let text: string | undefined;
    for (let start = 0; start < pieces.length; start++) {
      for (let end = start + 1; end <= pieces.length; end++) {
        if (pieces.slice(start, end).join(':') !== name) continue;
        const twin = straddleSafeTwin(
          resolver,
          name,
          twinPieces.slice(start, end).join(':'),
          context
        );
        if (text !== undefined && text !== twin) return SECRET_MASK;
        text = twin;
        break;
      }
    }
    return text ?? (name !== '' && inner.includes(name) ? SECRET_MASK : name);
  };
}

export function logTwinBag(
  _resolver: IntrinsicFunctionResolver,
  context?: ResolverContext
): RecordedSecretValues | undefined {
  return context?.recordedSecretValues ?? context?.inheritedSecrets;
}

/**
 * A nested child also reads its parent's twins via `inheritedSecrets`. Lookups only: never
 * register into the parent's bag from here.
 */
export function registeredLogTwin(
  _resolver: IntrinsicFunctionResolver,
  value: string,
  context?: ResolverContext
): string | undefined {
  const own = context?.recordedSecretValues
    ? LOG_TWINS_BY_PASS.get(context.recordedSecretValues)?.get(value)
    : undefined;
  const inherited = context?.inheritedSecrets
    ? LOG_TWINS_BY_PASS.get(context.inheritedSecrets)?.get(value)
    : undefined;
  if (own === undefined) return inherited;
  return inherited === undefined || inherited === own ? own : SECRET_MASK;
}

export function logTwinOfProduct(
  resolver: IntrinsicFunctionResolver,
  part: LogTwin,
  context?: ResolverContext
): LogTwin {
  if (isRecordedSecretForLog(resolver, part.result, context)) {
    return { result: part.result, twin: SECRET_MASK };
  }
  const registered = registeredLogTwin(resolver, part.result, context);
  if (registered === undefined || registered === part.twin) return part;
  return { result: part.result, twin: part.twin === part.result ? registered : SECRET_MASK };
}

export function recordLeafResolution(
  _resolver: IntrinsicFunctionResolver,
  context: ResolverContext,
  source: object,
  resolution: IntrinsicLeafResolution
): void {
  if (context.recordedSecretValues === undefined) return;
  recordIntrinsicLeafResolution(context.recordedSecretValues, source, resolution);
}

export function nestedPartResolution(
  _resolver: IntrinsicFunctionResolver,
  context: ResolverContext,
  part: unknown,
  resolved: string
): Pick<IntrinsicLeafResolution, 'input' | 'substitutions' | 'complete'> {
  const own =
    context.recordedSecretValues !== undefined && typeof part === 'object' && part !== null
      ? intrinsicLeafResolutionOf(context.recordedSecretValues, part)
      : undefined;
  if (own === undefined) return { input: resolved, substitutions: [], complete: true };
  return { input: own.input, substitutions: own.substitutions, complete: own.complete };
}

/** @internal */
export function rememberLogTwin(
  resolver: IntrinsicFunctionResolver,
  context: ResolverContext,
  result: string,
  twin: string
): void {
  if (twin === result) return;
  const bag = logTwinBag(resolver, context);
  if (!bag) return;
  let twins = LOG_TWINS_BY_PASS.get(bag);
  if (!twins) {
    twins = new Map<string, string>();
    LOG_TWINS_BY_PASS.set(bag, twins);
  }
  const existing = twins.get(result);
  twins.set(result, existing === undefined || existing === twin ? twin : SECRET_MASK);
}
