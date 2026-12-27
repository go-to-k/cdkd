import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import { displayMasked, logOperand, logRender, maskValueLeaves } from '../masking-display.js';
import { resolveDynamicReferencesWithLogTwin } from '../dynamic-refs.js';
import { recordLeafResolution } from '../masking.js';
import { markNonRetryable } from '../../retryable-errors.js';
import { IntrinsicResolutionRefusalError } from '../../../utils/error-handler.js';
import { type ResolverContext } from '../support.js';
import { recordTakenIfBranchIn } from '../parameter-secrets.js';
import { recordIntrinsicLeafResolutionAs } from '../../secret-redaction.js';
import { heldOperandText, sameConditionOperand } from '../../scalar-spelling.js';
import { readsWithheld, withheldTextOperands } from '../withheld-condition-text.js';

const WITHHELD_OPERAND = '(an operand compared with a parameter that may hold a secret)';

export async function resolveIf(
  resolver: IntrinsicFunctionResolver,
  ifArgs: [string, unknown, unknown],
  context: ResolverContext,
  source: object
): Promise<unknown> {
  const [conditionName, valueIfTrue, valueIfFalse] = ifArgs;
  // Record replacements on the `Fn::If` object, not the branch: the nested-stack carry reads the
  // record of what the template spells.
  const resolveBranch = async (branch: unknown): Promise<unknown> => {
    if (typeof branch === 'string') {
      const pass = await resolveDynamicReferencesWithLogTwin(resolver, branch, branch, context);
      recordLeafResolution(resolver, context, source, {
        input: branch,
        output: pass.result,
        substitutions: pass.substitutions,
        complete: pass.complete,
      });
      return pass.result;
    }
    const resolved = await resolver.resolveValue(branch, context);
    if (context.recordedSecretValues !== undefined) {
      recordIntrinsicLeafResolutionAs(context.recordedSecretValues, source, branch);
    }
    return resolved;
  };

  if (context.movedInputs?.conditions.has(conditionName)) {
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `Condition ${displayMasked(resolver, conditionName, context)} reads a parameter whose value is known only after the parent stack deploys`
      )
    );
  }

  // `Object.hasOwn`, not `in`: the template-controlled name could match an `Object.prototype`
  // member.
  if (!context.conditions || !Object.hasOwn(context.conditions, conditionName)) {
    // `String()` first: the name may not be a string, and `displayMasked` would throw a TypeError.
    resolver.logger.warn(
      `Condition ${displayMasked(resolver, String(conditionName), context)} not found in context, assuming false`
    );
    recordTakenIfBranchIn(context, source, false);
    return await resolveBranch(valueIfFalse);
  }

  const conditionValue = context.conditions[conditionName];
  const selectedValue = conditionValue ? valueIfTrue : valueIfFalse;

  resolver.logger.debug(
    `Resolved Fn::If: condition ${logRender(resolver, String(conditionName), context)} = ${conditionValue}, selected ${conditionValue ? 'true' : 'false'} branch`
  );

  recordTakenIfBranchIn(context, source, Boolean(conditionValue));
  return await resolveBranch(selectedValue);
}

export async function resolveEquals(
  resolver: IntrinsicFunctionResolver,
  equalsArgs: [unknown, unknown],
  context: ResolverContext
): Promise<boolean> {
  const [value1, value2] = equalsArgs;

  const withheld = await withheldTextOperands(resolver, [value1, value2], context);
  const [withheld1, withheld2] = withheld?.operands ?? [];
  const resolved1 = withheld1 ?? { value: await resolver.resolveValue(value1, context) };
  const resolved2 = withheld2 ?? { value: await resolver.resolveValue(value2, context) };

  // Both sides read bound numbers once an operand left the closed set.
  const held = withheld?.aborted === true ? undefined : context.heldParameterTexts;
  const result = sameConditionOperand(
    withheld1?.value ?? heldOperandText(value1, held, context.selectedPositions) ?? resolved1.value,
    withheld2?.value ?? heldOperandText(value2, held, context.selectedPositions) ?? resolved2.value
  );

  // The other operand beside the verdict would spell the withheld text.
  const hidden = readsWithheld(equalsArgs, context);
  const shown = (operand: { value: unknown }): string =>
    hidden
      ? WITHHELD_OPERAND
      : logOperand(
          resolver,
          JSON.stringify(maskValueLeaves(resolver, operand.value, context)),
          context,
          { structured: true }
        );
  resolver.logger.debug(
    `Resolved Fn::Equals: ${shown(resolved1)} === ${shown(resolved2)} resolved to ${logOperand(resolver, String(result), context, { render: String })}`
  );

  return result;
}

export async function resolveConditionReference(
  resolver: IntrinsicFunctionResolver,
  conditionName: string,
  context: ResolverContext
): Promise<boolean> {
  if (context.conditionResolver) {
    return await context.conditionResolver(conditionName);
  }

  if (context.conditions && Object.hasOwn(context.conditions, conditionName)) {
    return context.conditions[conditionName]!;
  }

  resolver.logger.warn(
    `Condition ${displayMasked(resolver, conditionName, context)} not found in context, assuming false`
  );
  return false;
}

export async function resolveAnd(
  resolver: IntrinsicFunctionResolver,
  conditions: unknown[],
  context: ResolverContext
): Promise<boolean> {
  if (!Array.isArray(conditions) || conditions.length < 2 || conditions.length > 10) {
    throw markNonRetryable(
      new Error(`Fn::And requires between 2 and 10 conditions, got ${conditions.length}`)
    );
  }

  const results: boolean[] = [];
  for (const condition of conditions) {
    const resolved = await resolver.resolveValue(condition, context);
    results.push(Boolean(resolved));
  }

  const result = results.every((r) => r === true);

  resolver.logger.debug(`Resolved Fn::And: [${results.join(', ')}] resolved to ${result}`);

  return result;
}

export async function resolveOr(
  resolver: IntrinsicFunctionResolver,
  conditions: unknown[],
  context: ResolverContext
): Promise<boolean> {
  if (!Array.isArray(conditions) || conditions.length < 2 || conditions.length > 10) {
    throw markNonRetryable(
      new Error(`Fn::Or requires between 2 and 10 conditions, got ${conditions.length}`)
    );
  }

  const results: boolean[] = [];
  for (const condition of conditions) {
    const resolved = await resolver.resolveValue(condition, context);
    results.push(Boolean(resolved));
  }

  const result = results.some((r) => r === true);

  resolver.logger.debug(`Resolved Fn::Or: [${results.join(', ')}] resolved to ${result}`);

  return result;
}

export async function resolveNot(
  resolver: IntrinsicFunctionResolver,
  notArgs: [unknown],
  context: ResolverContext
): Promise<boolean> {
  if (!Array.isArray(notArgs) || notArgs.length !== 1) {
    throw markNonRetryable(
      new Error(
        `Fn::Not requires exactly one condition, got ${Array.isArray(notArgs) ? notArgs.length : 0}`
      )
    );
  }

  const [condition] = notArgs;

  const resolved = await resolver.resolveValue(condition, context);
  const result = !resolved;

  resolver.logger.debug(`Resolved Fn::Not: ${Boolean(resolved)} resolved to ${result}`);

  return result;
}
