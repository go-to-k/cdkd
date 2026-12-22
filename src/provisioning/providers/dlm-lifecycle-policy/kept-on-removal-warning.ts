import { safeMsg } from '../../../utils/display-safe.js';

/** Names are template-borne: pass them through `safeMsg`. */
export const keptOnRemovalWarning = (
  logicalId: string,
  names: readonly string[],
  caller: 'deploy' | 'rollback'
): string => {
  const one = names.length === 1;
  const subject = one ? 'property' : 'properties';
  return caller === 'rollback'
    ? safeMsg`${logicalId} (AWS::DLM::LifecyclePolicy): ${subject} ${names.join(', ')} ${one ? 'is' : 'are'} absent from the state being restored; UpdateLifecyclePolicy keeps a field it is not sent, so the rollback leaves the value the failed deploy applied in place.`
    : safeMsg`${logicalId} (AWS::DLM::LifecyclePolicy): ${subject} ${names.join(', ')} ${one ? 'was' : 'were'} removed from the template and ${one ? 'keeps its' : 'keep their'} current AWS value, as CloudFormation leaves ${one ? 'it' : 'them'}; UpdateLifecyclePolicy keeps a field it is not sent. Declare the intended value explicitly to change it.`;
};
