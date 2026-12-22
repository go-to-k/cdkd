import {
  conditionsAssumedFalse,
  recordAssumedConditions,
} from '../../../deployment/assumed-conditions.js';
import {
  BINDING_CHECKS,
  type BindingCheckInput,
} from '../../../deployment/deploy-engine/deploy-flow/binding-checks.js';
import {
  parentSuppliedNumbers,
  rawParameterValues,
} from '../../../deployment/parameter-constraints.js';
import { isMarkedNonRetryable } from '../../../deployment/retryable-errors.js';
import { parametersReadByRules } from '../../../deployment/template-rules.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { logger } from './logger.js';

/** Leaves out a rule whose `RuleCondition` reads an unsettled value, and each such assertion. */
function decidableRules(
  template: CloudFormationTemplate,
  unsettled: ReadonlySet<string>
): Record<string, unknown> {
  const readsUnsettled = (name: string, rule: unknown): boolean =>
    [...parametersReadByRules({ ...template, Rules: { [name]: rule } })].some((ref) =>
      unsettled.has(ref)
    );
  return Object.fromEntries(
    Object.entries(template.Rules ?? {}).flatMap(([name, rule]) => {
      if (!readsUnsettled(name, rule)) return [[name, rule]];
      const { RuleCondition, Assertions } = (rule ?? {}) as Record<string, unknown>;
      if (!Array.isArray(Assertions) || readsUnsettled(name, { RuleCondition })) return [];
      const kept = Assertions.filter((assertion) => !readsUnsettled(name, assertion));
      return [[name, { ...(rule as object), Assertions: kept }]];
    })
  );
}

/**
 * The refusals of the deploy's `BINDING_CHECKS`. Whatever reads a value this diff cannot know is
 * left out first, so every reason returned is one the deploy gives too.
 */
export async function previewBindingRefusals(args: {
  template: CloudFormationTemplate;
  conditions: Readonly<Record<string, boolean>> | undefined;
  unsettledConditions: ReadonlySet<string>;
  suppliedParameters: Record<string, string>;
  parameterValues: Record<string, unknown>;
  unsettledParameters: ReadonlySet<string>;
  runWrittenParameters: ReadonlySet<string>;
  resolvePseudo: BindingCheckInput['resolvePseudo'];
}): Promise<string[]> {
  const { template, unsettledConditions, unsettledParameters } = args;
  const bag = args.conditions ?? {};
  const conditions = Object.fromEntries(
    Object.entries(bag).filter(([name]) => !unsettledConditions.has(name))
  );
  recordAssumedConditions(conditions, conditionsAssumedFalse(bag));

  // A constraint judges an SSM-typed parameter's path, which is settled whatever writes its value.
  const rawParameters = new Map(
    [...rawParameterValues(template, args.suppliedParameters)].filter(
      ([name]) => !unsettledParameters.has(name) || args.runWrittenParameters.has(name)
    )
  );
  const input: BindingCheckInput = {
    template: {
      ...template,
      ...(template.Outputs && {
        Outputs: Object.fromEntries(
          Object.entries(template.Outputs).filter(([, output]) => {
            const condition = (output as { Condition?: unknown } | null)?.Condition;
            return typeof condition !== 'string' || Object.hasOwn(conditions, condition);
          })
        ),
      }),
      ...(template.Rules && {
        Rules: decidableRules(template, unsettledParameters),
      }),
    },
    conditions,
    parameterValues: args.parameterValues,
    rawParameters,
    spellingUnknown: parentSuppliedNumbers(template, args.suppliedParameters),
    resolvePseudo: args.resolvePseudo,
  };

  const reasons: string[] = [];
  for (const check of BINDING_CHECKS) {
    try {
      await check.run(input);
    } catch (error) {
      if (error instanceof Error && isMarkedNonRetryable(error)) reasons.push(error.message);
      else
        logger.debug(
          safeMsg`Could not preview check ${check.id}: ${describeAwsFailure(error).detail}`
        );
    }
  }
  return reasons;
}
