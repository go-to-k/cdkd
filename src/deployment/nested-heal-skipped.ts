import type { ResourceChange } from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';
import { unfinishedChildSkippedWarning } from './unfinished-nested-children.js';

/** For a nested stack run only for what is below it that cannot run: a value it is passed is masked. */
export function healRowSkippedWarning(change: ResourceChange, stackName: string): string {
  const { logicalId } = change;
  if (change.nestedChildUnfinished === true) {
    return unfinishedChildSkippedWarning(stackName, logicalId);
  }
  if (change.nestedChildSsmKey === true) {
    return safeMsg`${logicalId}: the nested stack is not updated to read again the SSM parameter a key it passes names, as CloudFormation reads it on every update: its Parameters read a value cdkd stores masked. It is read by the next deploy that changes this nested stack; until then each deploy repeats this warning.`;
  }
  if (change.nestedChildOutsideRead === true) {
    return safeMsg`${logicalId}: the nested stack is not updated although a value it reads from outside the stack (Parameter Store, or another stack's export or output) may have changed: its Parameters read a value cdkd stores masked. The value is sent by the next deploy that changes this nested stack; until then each deploy repeats this warning.`;
  }
  if (change.nestedChildMaskedRead === true) {
    return safeMsg`${logicalId}: the nested stack is not updated to give again an output that cdkd stores masked: its Parameters read a value cdkd stores masked.`;
  }
  return safeMsg`${logicalId}: the nested stack is not updated to re-spell its SSM parameter name (go-to-k/cdkd#6282): its Parameters read a value cdkd stores masked. It is re-spelled by the next deploy that changes this nested stack; until then each deploy checks it again and repeats this warning.`;
}
