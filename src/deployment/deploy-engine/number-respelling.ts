import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceChange, StackState } from '../../types/state.js';
import { CdkdError } from '../../utils/error-handler.js';
import type { DeployEngine } from '../deploy-engine.js';
import type { ResolverContext } from '../intrinsic-function-resolver.js';
import { numberParameterTexts, numberSpellings } from '../intrinsic-resolver/number-text.js';
import {
  numberRespellingOutputs,
  numberRespellingReplacements,
} from '../number-respelling-refusal.js';
import { markNonRetryable } from '../retryable-errors.js';
import { isNestedRecordName } from '../../state/nested-stack-name.js';

/** Before any provider call: a replacement, or a nested stack's output change, only #9493 causes. */
export async function refuseNumberRespelling(
  engine: DeployEngine,
  args: {
    stackName: string;
    currentState: StackState;
    effectiveTemplate: CloudFormationTemplate;
    parameterValues: Record<string, unknown>;
    conditions: Record<string, boolean>;
    changes: ReadonlyMap<string, ResourceChange>;
    diffResolverContext: ResolverContext;
    replaceTargets: ReadonlySet<string> | undefined;
  }
): Promise<void> {
  const spellings = numberSpellings(
    numberParameterTexts(args.effectiveTemplate, engine.options.parameters),
    args.parameterValues
  );
  if (spellings.size === 0) return;
  const refusals = numberRespellingReplacements(
    args.changes,
    spellings,
    args.replaceTargets,
    args.effectiveTemplate
  ).map(([, reason]) => reason);
  if (engine.options.parentStackInfo !== undefined || isNestedRecordName(args.stackName)) {
    const outputs: Record<string, unknown> = {};
    for (const [name, output] of Object.entries(args.effectiveTemplate.Outputs ?? {})) {
      const condition = (output as { Condition?: unknown }).Condition;
      if (typeof condition === 'string' && args.conditions[condition] !== true) continue;
      try {
        outputs[name] = await engine.resolver.resolve(
          (output as { Value?: unknown }).Value,
          args.diffResolverContext
        );
      } catch {
        // Unresolvable before the deploy: it is resolved after provisioning, as before.
      }
    }
    refusals.push(
      ...numberRespellingOutputs(
        args.stackName,
        args.currentState,
        { outputs },
        { spellings },
        args.effectiveTemplate
      )
    );
  }
  if (refusals.length > 0) {
    throw markNonRetryable(
      new CdkdError(
        `Stack ${args.stackName}: ${refusals.join('\n')}`,
        'NUMBER_PARAMETER_RESPELLING_REFUSED'
      )
    );
  }
}
