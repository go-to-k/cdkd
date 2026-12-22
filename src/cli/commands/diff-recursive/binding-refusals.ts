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

/** Pseudo parameters whose deploy value the diff may not know yet. */
const UNSETTLED_PSEUDO_PARAMETERS: readonly string[] = ['AWS::StackId', 'AWS::NotificationARNs'];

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
  resolvePseudo: BindingCheckInput['resolvePseudo'];
}): Promise<string[]> {
  const { template, unsettledConditions, unsettledParameters } = args;
  const bag = args.conditions ?? {};
  const conditions = Object.fromEntries(
    Object.entries(bag).filter(([name]) => !unsettledConditions.has(name))
  );
  recordAssumedConditions(conditions, conditionsAssumedFalse(bag));

  const unsettledRefs = new Set([...unsettledParameters, ...UNSETTLED_PSEUDO_PARAMETERS]);
  const rawParameters = new Map(
    [...rawParameterValues(template, args.suppliedParameters)].filter(
      ([name]) => !unsettledParameters.has(name)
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
        Rules: Object.fromEntries(
          Object.entries(template.Rules).filter(
            ([name, rule]) =>
              ![...parametersReadByRules({ ...template, Rules: { [name]: rule } })].some((ref) =>
                unsettledRefs.has(ref)
              )
          )
        ),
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
