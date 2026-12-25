import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import { logOperand, maskValueLeaves } from '../masking-display.js';
import { markNonRetryable } from '../../retryable-errors.js';
import { type ResolverContext, quotedRender } from '../support.js';
import { readsHeldText, resolveHeldReferences } from '../held-references.js';
import { recordIntrinsicLeafResolutionAs } from '../../secret-redaction.js';

export async function resolveFindInMap(
  resolver: IntrinsicFunctionResolver,
  findInMapArgs: [unknown, unknown, unknown] | [unknown, unknown, unknown, unknown],
  context: ResolverContext,
  source: object
): Promise<unknown> {
  const [rawMapName, rawTopLevelKey, rawSecondLevelKey, rawOptions] = findInMapArgs;

  const mapName = String(await resolver.resolveValue(rawMapName, context));
  const topLevelKey = String(await resolver.resolveValue(rawTopLevelKey, context));
  const secondLevelKey = String(await resolver.resolveValue(rawSecondLevelKey, context));

  const hasDefaultValue =
    typeof rawOptions === 'object' &&
    rawOptions !== null &&
    !Array.isArray(rawOptions) &&
    'DefaultValue' in (rawOptions as Record<string, unknown>);
  const resolveDefault = async (): Promise<unknown> => {
    const node = (rawOptions as Record<string, unknown>)['DefaultValue'];
    const value = await resolver.resolveValue(node, context);
    if (context.recordedSecretValues !== undefined && readsHeldText(node, context.template)) {
      recordIntrinsicLeafResolutionAs(context.recordedSecretValues, source, node);
    }
    return value;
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
      new Error(
        `Fn::FindInMap: mapping ${quotedRender(logOperand(resolver, mapName, context, { render: 'plain' }), "'")} not found in Mappings section`
      )
    );
  }

  const topLevel = Object.hasOwn(map, topLevelKey) ? map[topLevelKey] : undefined;
  if (!topLevel || typeof topLevel !== 'object') {
    if (hasDefaultValue) {
      return await resolveDefault();
    }
    throw markNonRetryable(
      new Error(
        `Fn::FindInMap: top-level key ${quotedRender(logOperand(resolver, topLevelKey, context, { render: 'plain' }), "'")} ` +
          `not found in mapping ${quotedRender(logOperand(resolver, mapName, context, { render: 'plain' }), "'")}`
      )
    );
  }

  if (!Object.hasOwn(topLevel, secondLevelKey)) {
    if (hasDefaultValue) {
      return await resolveDefault();
    }
    throw markNonRetryable(
      new Error(
        `Fn::FindInMap: second-level key ${quotedRender(logOperand(resolver, secondLevelKey, context, { render: 'plain' }), "'")} ` +
          `not found in mapping ${quotedRender(logOperand(resolver, mapName, context, { render: 'plain' }), "'")} under ` +
          // `under`, not `->`: pasted into a shell, `>` redirects onto the quoted key.
          `top-level key ${quotedRender(logOperand(resolver, topLevelKey, context, { render: 'plain' }), "'")}`
      )
    );
  }

  const result = topLevel[secondLevelKey];
  resolver.logger.debug(
    `Resolved Fn::FindInMap: ${logOperand(resolver, mapName, context)}.` +
      `${logOperand(resolver, topLevelKey, context)}.` +
      `${logOperand(resolver, secondLevelKey, context)} resolved to ` +
      `${logOperand(resolver, JSON.stringify(maskValueLeaves(resolver, result, context)), context, { structured: true })}`
  );
  return await resolveHeldReferences(resolver, result, context, source, true);
}
