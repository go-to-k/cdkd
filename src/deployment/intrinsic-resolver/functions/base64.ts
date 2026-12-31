import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import { logOperand } from '../masking-display.js';
import {
  hasLogOnlyNeedles,
  logTextOfLeaf,
  maskNeedlesForLog,
  maskNeedlesOfBags,
  maskPrintedNeedlesForLog,
} from '../masking.js';
import { markNonRetryable } from '../../retryable-errors.js';
import { carriesDynamicReference, type ResolverContext } from '../support.js';
import { alreadyResolvedByParent } from '../held-references.js';
import { keepsSecretReferenceToken } from '../context.js';
import {
  SECRET_MASK,
  embedsFreshNoEchoValue,
  markNoEchoParameterClass,
  hasMaskableValues,
  recordDerivedMaskOnlyValue,
  recordFreshNoEchoValuesIn,
  recordLogOnlyValue,
} from '../../secret-redaction.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { composedOfTemplateText } from '../../secret-redaction/public-provenance.js';
import { attributionRefusedReadsOf } from '../../secret-redaction/nested-stack/refused-parameter-reads.js';
import { literalTextHoldsSubFloorSecret } from '../../secret-redaction/positions.js';

/** An earlier cdkd encoded such a text as it stood; every cdkd resolved what the others give. */
const yieldsHeldText = (value: unknown): boolean =>
  !carriesDynamicReference(value) &&
  !/"Fn::(Join|Sub|GetAtt|ImportValue|GetStackOutput)"/.test(JSON.stringify(value));

/** No needle finds a short secret of the parent stack, and no read of the encoding is placed. */
const encodesInheritedShortSecret = (
  value: unknown,
  resolvedValue: string,
  { inheritedSecrets }: ResolverContext
): boolean =>
  inheritedSecrets !== undefined &&
  attributionRefusedReadsOf(value, inheritedSecrets) !== undefined &&
  literalTextHoldsSubFloorSecret(resolvedValue, inheritedSecrets);

/**
 * Registers `result`, an encoding of `resolvedValue`, wherever that text is known to be secret.
 * Answers whether state must not hold it.
 */
export function recordEncodedText(
  resolver: IntrinsicFunctionResolver,
  value: unknown,
  resolvedValue: string,
  result: string,
  context: ResolverContext
): boolean {
  // Needles match literally, so register the encoding. Template-only input ignores the position
  // twin: a literal may equal a masked piece.
  const inputLogText = logTextOfLeaf(resolver, resolvedValue, context);
  const positioned =
    !composedOfTemplateText(value, context.template) && inputLogText !== resolvedValue;
  const persistsMasked =
    context.recordedSecretValues !== undefined &&
    (positioned ||
      encodesInheritedShortSecret(value, resolvedValue, context) ||
      maskNeedlesForLog(resolver, resolvedValue, context) !== resolvedValue);
  if (context.recordedSecretValues && persistsMasked) {
    recordDerivedMaskOnlyValue(context.recordedSecretValues, result);
    // Mark only a FRESH NoEcho encoding as fresh; marking ordinary secrets would update the
    // resource on every deploy.
    if (embedsFreshNoEchoValue(resolvedValue, context.recordedSecretValues)) {
      recordFreshNoEchoValuesIn(result, context.recordedSecretValues);
      if (embedsFreshNoEchoValue(resolvedValue, context.recordedSecretValues, 'parameter')) {
        markNoEchoParameterClass(context.recordedSecretValues, result);
      }
    }
  }
  // Log-only needle, outside the persist guard: this class must not affect what is persisted.
  if (
    context.recordedSecretValues &&
    hasLogOnlyNeedles(resolver, context) &&
    maskPrintedNeedlesForLog(resolver, resolvedValue, context) !==
      maskNeedlesForLog(resolver, resolvedValue, context)
  ) {
    recordLogOnlyValue(context.recordedSecretValues, result);
  }
  // Record print-only matches in `printingSecrets`, never the pass bag, whose log-only needles
  // decide an export alias.
  const printing = context.printingSecrets;
  let withPrinting: string | undefined;
  const maskedWithPrinting = (): string =>
    (withPrinting ??= maskNeedlesOfBags(resolver, resolvedValue, context, printing));
  if (
    printing !== undefined &&
    hasMaskableValues(printing) &&
    maskedWithPrinting() !== maskPrintedNeedlesForLog(resolver, resolvedValue, context)
  ) {
    recordLogOnlyValue(printing, result);
  }
  const sink = context.secretNameSink;
  if (
    sink !== undefined &&
    hasMaskableValues(sink) &&
    maskNeedlesOfBags(resolver, resolvedValue, context, printing, sink) !== maskedWithPrinting()
  ) {
    recordLogOnlyValue(sink, result);
  }
  return persistsMasked;
}

export async function resolveBase64(
  resolver: IntrinsicFunctionResolver,
  value: unknown,
  context: ResolverContext
): Promise<string> {
  const resolvedValue = await resolver.resolveValue(value, context);

  if (typeof resolvedValue !== 'string') {
    throw markNonRetryable(
      new Error(`Fn::Base64: value must resolve to a string, got ${typeof resolvedValue}`)
    );
  }

  // Diff pass answers the mask, matching what deploy persists; not with a fresh NoEcho value,
  // which must diff UPDATE.
  if (
    context.skipDynamicReferences === true &&
    keepsSecretReferenceToken(resolvedValue) &&
    !(
      context.keepHeldText === 'as-sent' &&
      yieldsHeldText(value) &&
      !alreadyResolvedByParent(resolvedValue, context)
    ) &&
    !(
      context.recordedSecretValues !== undefined &&
      embedsFreshNoEchoValue(resolvedValue, context.recordedSecretValues)
    )
  ) {
    resolver.logger.debug(
      safeMsg`Resolved Fn::Base64: ${logOperand(resolver, logTextOfLeaf(resolver, resolvedValue, context), context)} resolved to ${SECRET_MASK} (an unresolved secret reference, compared as the mask the deploy persists)`
    );
    return SECRET_MASK;
  }

  const result = Buffer.from(resolvedValue).toString('base64');

  const inputLogText = logTextOfLeaf(resolver, resolvedValue, context);
  recordEncodedText(resolver, value, resolvedValue, result, context);

  resolver.logger.debug(
    `Resolved Fn::Base64: ${logOperand(resolver, inputLogText, context)} resolved to ${logOperand(resolver, inputLogText !== resolvedValue ? SECRET_MASK : result, context)}`
  );
  return result;
}
