import { pasteableCommand } from '../../utils/pasteable-command.js';
import {
  hasReasonlessBaselineRefusal,
  hasUnverifiableParameterRefusal,
  type ResourceState,
} from '../../types/state.js';

function acceptRefusedRemedy(): string {
  return (
    'Once the deployed template no longer reads a parameter at this resource, ' +
    `${
      pasteableCommand('cdkd state refresh-observed', [
        { hole: 'stack' },
        { flag: '--accept-refused', hole: 'logicalId' },
        { flag: '--template', hole: 'file' },
      ]).command
    } ` +
    'records a baseline on your assertion that AWS holds no secret the template does not spell as ' +
    'a dynamic reference.'
  );
}

/** Never echo the recorded refusal reason: the record is unvalidated input. */
export function refusedBaselineRemedy(
  record:
    | Pick<ResourceState, 'observedBaselineRefused' | 'observedBaselineRefusalReason'>
    | undefined
): string | undefined {
  if (hasUnverifiableParameterRefusal(record)) {
    return (
      'Deploying a change does NOT clear this refusal: the resource reads a template parameter ' +
      'whose deployed value cdkd could not prove, so only a deploy that replaces the resource, ' +
      'or a re-import while a CloudFormation stack can prove that value, restores a baseline. ' +
      acceptRefusedRemedy()
    );
  }
  if (hasReasonlessBaselineRefusal(record)) {
    return (
      'This refusal was recorded without a reason this cdkd recognizes: a deploy that actually ' +
      'CHANGES this resource restores a baseline unless the resource reads a template ' +
      'parameter, and then only a deploy that replaces the resource, or a re-import while a ' +
      "CloudFormation stack can prove the parameter's deployed value, does. " +
      acceptRefusedRemedy()
    );
  }
  return undefined;
}
