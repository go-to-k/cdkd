import { safeMsg } from '../../../utils/display-safe.js';
import { refuseNoValueOutputs } from '../../output-value-preflight.js';
import { refuseFailedTemplateRules } from '../../template-rules.js';
import {
  parentSuppliedNumbers,
  rawParameterValues,
  refuseParameterConstraintViolations,
  ruleParameterValues,
} from '../../parameter-constraints.js';
import {
  buildConditionVerdictRecord,
  conditionInputsFrom,
  conditionsReadByDiff,
  deployConditionInputs,
  parentSuppliedValues,
} from '../../condition-verdicts.js';
import { buildResolverContext } from '../resolver-context.js';
import type { DeployEngine } from '../../deploy-engine.js';
import type { StackState } from '../../../types/state.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';

export async function evaluateDeployConditions(
  engine: DeployEngine,
  {
    stackName,
    template,
    currentState,
    parameterValues,
  }: {
    stackName: string;
    template: CloudFormationTemplate;
    currentState: StackState;
    parameterValues: Record<string, unknown>;
  }
): Promise<{
  conditions: Record<string, boolean>;
  conditionVerdicts: ReturnType<typeof buildConditionVerdictRecord>;
}> {
  const context = buildResolverContext(
    engine.resolverContextDeps(),
    {
      template,
      resources: currentState.resources,
      parameters: parameterValues,
    },
    stackName
  );
  engine.secretsRun.conditionsPassSecrets = context.recordedSecretValues;
  const conditions = await engine.resolver.evaluateConditions(context);
  engine.logger.debug(
    safeMsg`Evaluated ${Object.keys(conditions).length} conditions: ${Object.keys(conditions).join(', ')}`
  );
  refuseNoValueOutputs(template.Outputs, conditions);
  const rawParameters = rawParameterValues(template, engine.options.parameters);
  const spellingUnknown = parentSuppliedNumbers(template, engine.options.parameters);
  refuseParameterConstraintViolations(template, rawParameters, spellingUnknown);
  await refuseFailedTemplateRules(
    template,
    ruleParameterValues(template, parameterValues, rawParameters, spellingUnknown),
    (name) => engine.resolver.resolve({ Ref: name }, context)
  );
  let conditionVerdicts: ReturnType<typeof buildConditionVerdictRecord>;
  if (conditionsReadByDiff(template, conditions).size > 0) {
    const { tokens, unavailable } = deployConditionInputs(
      parameterValues,
      engine.options.inheritedSecrets,
      new Set(Object.keys(currentState.resources))
    );
    // Exclude plain parent-supplied values too: the inherited corpus can miss a short ancestor
    // secret embedded in one.
    for (const name of parentSuppliedValues(
      template,
      engine.options.parameters,
      new Set(Object.keys(tokens))
    )) {
      unavailable.add(name);
    }
    conditionVerdicts = buildConditionVerdictRecord(
      template,
      conditions,
      conditionInputsFrom({ tokens, bound: parameterValues, unavailable })
    );
  }
  return { conditions, conditionVerdicts };
}
