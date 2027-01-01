import { forgetMappingDefault, givenNumberText, noteMappingDefault } from '../number-text.js';
import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import { logOperand, maskValueLeaves } from '../masking-display.js';
import { markNonRetryable } from '../../retryable-errors.js';
import { type ResolverContext, quotedRender } from '../support.js';
import { readsHeldText, resolveHeldReferences } from '../held-references.js';
import { SECRET_MASK, recordIntrinsicLeafResolutionAs } from '../../secret-redaction.js';
import { composedOfTemplateText } from '../../secret-redaction/public-provenance.js';
import { AWS_NO_VALUE } from '../ref-values.js';
import {
  type ComputedOperand,
  computedOperandText,
  maskedOperands,
  taintComputedResult,
} from '../computed-taint.js';

export async function resolveFindInMap(
  resolver: IntrinsicFunctionResolver,
  findInMapArgs: [unknown, unknown, unknown] | [unknown, unknown, unknown, unknown],
  context: ResolverContext,
  source: object
): Promise<unknown> {
  const [rawMapName, rawTopLevelKey, rawSecondLevelKey, rawOptions] = findInMapArgs;

  // A mapping's keys are texts, so a Number parameter names one by the text it was given.
  const operandOf = async (node: unknown): Promise<ComputedOperand> => {
    const value = await resolver.resolveValue(node, context);
    return { node, value: givenNumberText(context, node, value) ?? value };
  };
  const operands: ComputedOperand[] = [
    await operandOf(rawMapName),
    await operandOf(rawTopLevelKey),
    await operandOf(rawSecondLevelKey),
  ];
  const [mapName, topLevelKey, secondLevelKey] = operands.map(({ value }) => String(value)) as [
    string,
    string,
    string,
  ];
  // Rendered before the taint, which then masks the result, the default and every line around.
  const masked = maskedOperands(resolver, operands, context);
  const [mapText, topText, secondText] = operands.map((operand, index) =>
    computedOperandText(operand, masked[index]!)
  ) as [string, string, string];
  const loggedMap = logOperand(resolver, mapText, context);
  const loggedTop = logOperand(resolver, topText, context);
  const loggedSecond = logOperand(resolver, secondText, context);
  const quotedMap = quotedRender(logOperand(resolver, mapText, context, { render: 'plain' }), "'");
  const quotedTop = quotedRender(logOperand(resolver, topText, context, { render: 'plain' }), "'");
  const quotedSecond = quotedRender(
    logOperand(resolver, secondText, context, { render: 'plain' }),
    "'"
  );
  taintComputedResult(masked);

  const hasDefaultValue =
    typeof rawOptions === 'object' &&
    rawOptions !== null &&
    !Array.isArray(rawOptions) &&
    'DefaultValue' in (rawOptions as Record<string, unknown>);
  const resolveDefault = async (): Promise<unknown> => {
    const node = (rawOptions as Record<string, unknown>)['DefaultValue'];
    const value = await resolver.resolveValue(node, context);
    noteMappingDefault(source, node);
    if (context.recordedSecretValues !== undefined && readsHeldText(node, context.template)) {
      recordIntrinsicLeafResolutionAs(context.recordedSecretValues, source, node);
    }
    // The same line as a found entry: a masked key must not show whether it is in the mapping.
    // A default read from anything but template text may hold a secret no bag records here.
    logResolved(
      composedOfTemplateText(node, context.template)
        ? value === AWS_NO_VALUE
          ? '{"Ref":"AWS::NoValue"}'
          : JSON.stringify(maskValueLeaves(resolver, value, context))
        : SECRET_MASK
    );
    return value;
  };
  const logResolved = (resultText: string): void => {
    resolver.logger.debug(
      `Resolved Fn::FindInMap: ${loggedMap}.${loggedTop}.${loggedSecond} resolved to ` +
        `${logOperand(resolver, resultText, context, { structured: true })}`
    );
  };

  const mappings = context.template.Mappings;
  // `hasOwn`: mapping keys are free-form template text. `!= null`: an empty YAML `Mappings:`
  // parses to null.
  const map = (
    mappings != null && Object.hasOwn(mappings, mapName) ? mappings[mapName] : undefined
  ) as Record<string, Record<string, unknown>> | undefined;

  if (!mappings) {
    if (hasDefaultValue) {
      return await resolveDefault();
    }
    throw markNonRetryable(new Error(`Fn::FindInMap: no Mappings section found in template`));
  }

  if (!map) {
    if (hasDefaultValue) {
      return await resolveDefault();
    }
    // Mask each raw resolved value, not the finished message: only that reaches the floorless
    // whole-value arm.
    throw markNonRetryable(
      new Error(`Fn::FindInMap: mapping ${quotedMap} not found in Mappings section`)
    );
  }

  const topLevel = Object.hasOwn(map, topLevelKey) ? map[topLevelKey] : undefined;
  if (!topLevel || typeof topLevel !== 'object') {
    if (hasDefaultValue) {
      return await resolveDefault();
    }
    throw markNonRetryable(
      new Error(`Fn::FindInMap: top-level key ${quotedTop} ` + `not found in mapping ${quotedMap}`)
    );
  }

  if (!Object.hasOwn(topLevel, secondLevelKey)) {
    if (hasDefaultValue) {
      return await resolveDefault();
    }
    throw markNonRetryable(
      new Error(
        `Fn::FindInMap: second-level key ${quotedSecond} ` +
          `not found in mapping ${quotedMap} under ` +
          // `under`, not `->`: pasted into a shell, `>` redirects onto the quoted key.
          `top-level key ${quotedTop}`
      )
    );
  }

  forgetMappingDefault(source);
  const result = topLevel[secondLevelKey];
  logResolved(JSON.stringify(maskValueLeaves(resolver, result, context)));
  return await resolveHeldReferences(resolver, result, context, source, true);
}
