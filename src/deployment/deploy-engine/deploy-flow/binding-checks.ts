import { refuseNoValueOutputs } from '../../output-value-preflight.js';
import {
  refuseParameterConstraintViolations,
  ruleParameterValues,
} from '../../parameter-constraints.js';
import { refuseFailedTemplateRules, type PseudoParameterResolver } from '../../template-rules.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';

export interface BindingCheckInput {
  readonly template: CloudFormationTemplate;
  readonly conditions: Record<string, boolean>;
  readonly parameterValues: Record<string, unknown>;
  readonly rawParameters: ReadonlyMap<string, string>;
  readonly spellingUnknown: ReadonlySet<string>;
  readonly resolvePseudo: PseudoParameterResolver;
}

/**
 * Checks run in order once parameters and conditions are bound, and must throw before anything
 * changes, marked non-retryable; `cdkd diff` previews them through this same list.
 */
export const BINDING_CHECKS = [
  {
    id: 'no-value-outputs',
    run: ({ template, conditions }: BindingCheckInput): void =>
      refuseNoValueOutputs(template.Outputs, conditions),
  },
  {
    id: 'parameter-constraints',
    run: ({ template, rawParameters, spellingUnknown }: BindingCheckInput): void =>
      refuseParameterConstraintViolations(template, rawParameters, spellingUnknown),
  },
  {
    id: 'template-rules',
    run: (input: BindingCheckInput): Promise<void> =>
      refuseFailedTemplateRules(
        input.template,
        ruleParameterValues(
          input.template,
          input.parameterValues,
          input.rawParameters,
          input.spellingUnknown
        ),
        input.resolvePseudo
      ),
  },
] as const;

export type BindingCheckId = (typeof BINDING_CHECKS)[number]['id'];
