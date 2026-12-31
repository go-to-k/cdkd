import { safeMsg } from '../../../utils/display-safe.js';
import { parentSuppliedNumbers, rawParameterValues } from '../../parameter-constraints.js';
import { BINDING_CHECKS, type BindingCheckInput } from './binding-checks.js';
import {
  buildConditionVerdictRecord,
  conditionInputsFrom,
  conditionsReadByDiff,
  deployConditionInputs,
  parentSuppliedValues,
} from '../../condition-verdicts.js';
import { buildResolverContext } from '../resolver-context.js';
import { withResolvedPolicies } from '../../resource-policies.js';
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
    evaluateRefusedConditionSection,
  }: {
    stackName: string;
    template: CloudFormationTemplate;
    currentState: StackState;
    parameterValues: Record<string, unknown>;
    /** `cdkd import`'s outputs pass: see `ResolverContext.evaluateRefusedConditionSection`. */
    evaluateRefusedConditionSection?: true;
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
  if (engine.options.parameters) context.suppliedParameterTexts = engine.options.parameters;
  if (evaluateRefusedConditionSection) context.evaluateRefusedConditionSection = true;
  engine.secretsRun.conditionsPassSecrets = context.recordedSecretValues;
  const conditions = await engine.resolver.evaluateConditions(context);
  engine.logger.debug(
    safeMsg`Evaluated ${Object.keys(conditions).length} conditions: ${Object.keys(conditions).join(', ')}`
  );
  const checked: BindingCheckInput = {
    template,
    conditions,
    parameterValues,
    rawParameters: rawParameterValues(template, engine.options.parameters),
    spellingUnknown: parentSuppliedNumbers(template, engine.options.parameters),
    resolvePseudo: (name) => engine.resolver.resolve({ Ref: name }, context),
  };
  for (const check of BINDING_CHECKS) await check.run(checked);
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

export async function settleDeployPolicies(
  engine: DeployEngine,
  input: {
    stackName: string;
    template: CloudFormationTemplate;
    currentState: StackState;
    parameterValues: Record<string, unknown>;
    conditions: Record<string, boolean>;
  }
): Promise<CloudFormationTemplate> {
  const { template, conditions } = input;
  return withResolvedPolicies(
    template,
    (value) =>
      engine.resolver.resolve(
        value,
        buildResolverContext(
          engine.resolverContextDeps(),
          {
            template,
            resources: input.currentState.resources,
            parameters: input.parameterValues,
            conditions,
          },
          input.stackName
        )
      ),
    { conditions }
  );
}
