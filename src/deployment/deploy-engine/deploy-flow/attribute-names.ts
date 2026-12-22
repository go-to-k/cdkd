import {
  bindGetAttAttributeNames,
  invalidGetAttAttributeNames,
} from '../../../analyzer/getatt-attribute-names.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../retryable-errors.js';
import type { DeployEngine } from '../../deploy-engine.js';

export function bindDeployAttributeNames(
  engine: DeployEngine,
  template: CloudFormationTemplate,
  parameterValues: Readonly<Record<string, unknown>>
): CloudFormationTemplate {
  const refusals = invalidGetAttAttributeNames(template);
  if (refusals.length > 0) {
    throw markNonRetryable(new CdkdError(refusals.join('\n'), 'GETATT_ATTRIBUTE_NAME_INVALID'));
  }
  return bindGetAttAttributeNames(
    template,
    parameterValues,
    engine.noEchoRun.inheritedNoEchoParameters
  );
}
