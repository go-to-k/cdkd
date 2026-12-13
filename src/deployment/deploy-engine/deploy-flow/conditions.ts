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
import { refusingBeforeApplying } from '../../prior-attempt-scope.js';
import { buildResolverContext } from '../resolver-context.js';
import type { DeployEngine } from '../../deploy-engine.js';
import type { StackState } from '../../../types/state.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';

/**
 * Step 2.6 of a deploy: the condition values, and the verdicts the final save
 * records for `cdkd diff` (moved from `deploy-flow.ts`).
 */
async function evaluateDeployConditionsChecked(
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
  // 2.6. Evaluate conditions from template
  const context = buildResolverContext(
    engine.resolverContextDeps(),
    {
      template,
      resources: currentState.resources,
      parameters: parameterValues,
    },
    stackName
  );
  // go-to-k/cdkd#7844: the bag before the evaluation, so a read recorded by
  // a condition that then throws is still redacted on the failure save.
  engine.secretsRun.conditionsPassSecrets = context.recordedSecretValues;
  const conditions = await engine.resolver.evaluateConditions(context);
  engine.logger.debug(
    safeMsg`Evaluated ${Object.keys(conditions).length} conditions: ${Object.keys(conditions).join(', ')}`
  );
  // CloudFormation rejects an Output whose Value evaluates to
  // AWS::NoValue before it creates anything (issue #4077), so refuse it
  // here, before provisioning, rather than publishing nothing after it.
  refuseNoValueOutputs(template.Outputs, conditions);
  // CloudFormation checks parameter constraints and evaluates the template's
  // `Rules` before creating or updating anything (issue #7438), both on the
  // RAW values; a nested child's template reaches here through its own
  // engine, with the parameters its parent passed.
  // A number a parent passed has lost its spelling (`parentSuppliedNumbers`).
  const rawParameters = rawParameterValues(template, engine.options.parameters);
  const spellingUnknown = parentSuppliedNumbers(template, engine.options.parameters);
  refuseParameterConstraintViolations(template, rawParameters, spellingUnknown);
  await refuseFailedTemplateRules(
    template,
    ruleParameterValues(template, parameterValues, rawParameters, spellingUnknown),
    (name) => engine.resolver.resolve({ Ref: name }, context)
  );
  // go-to-k/cdkd#4479: the verdicts `cdkd diff` cannot compute (a condition
  // over a parameter a nested child received from a secret), each with the
  // fingerprint the diff must recompute to reuse it. Persisted by the final
  // save and the no-change save below; the other saves of a deploy rebuild
  // state without it, so a failed or interrupted deploy leaves NO record and
  // the next diff falls back to the FALSE branch, never a stale verdict.
  // Skipped when the template has no condition the diff reads: the token
  // derivation redacts every parameter value, which a child with no such
  // condition does not need.
  let conditionVerdicts: ReturnType<typeof buildConditionVerdictRecord>;
  if (conditionsReadByDiff(template, conditions).size > 0) {
    // A parameter the resolver would serve from a STATE resource of the same
    // logical id (`Ref` checks resources first) is no input.
    const { tokens, unavailable } = deployConditionInputs(
      parameterValues,
      engine.options.inheritedSecrets,
      new Set(Object.keys(currentState.resources))
    );
    // A plain value the parent supplied is no input either: the inherited
    // corpus can miss a short ancestor secret embedded in it.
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

/** {@link evaluateDeployConditionsChecked}; it writes nothing, so its refusals (parameter constraints, `Rules`, no-value outputs) change nothing (go-to-k/cdkd#8256). */
export async function evaluateDeployConditions(
  ...args: Parameters<typeof evaluateDeployConditionsChecked>
): ReturnType<typeof evaluateDeployConditionsChecked> {
  return refusingBeforeApplying(evaluateDeployConditionsChecked)(...args);
}
