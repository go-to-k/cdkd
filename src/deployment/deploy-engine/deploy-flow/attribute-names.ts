import { invalidGetAttAttributeNames } from '../../../analyzer/getatt-attribute-names.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../retryable-errors.js';

export function refuseInvalidAttributeNames(template: CloudFormationTemplate): void {
  const refusals = invalidGetAttAttributeNames(template);
  if (refusals.length > 0) {
    throw markNonRetryable(new CdkdError(refusals.join('\n'), 'GETATT_ATTRIBUTE_NAME_INVALID'));
  }
}
