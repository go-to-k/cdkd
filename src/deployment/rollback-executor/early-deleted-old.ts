import { isInlinePolicyType } from '../superseded-resources.js';
import type { CompletedOperation } from './types.js';

export function earlyDeletedOld(
  op: Pick<CompletedOperation, 'oldDeletedBeforeCreate' | 'oldResourceMaySurvive'>,
  oldType: string,
  unconfirmedFoundGone = false
): 'before-create' | 'during-deploy' | undefined {
  if (isInlinePolicyType(oldType)) return undefined;
  if (op.oldResourceMaySurvive !== undefined) {
    return op.oldResourceMaySurvive === 'unconfirmed' && unconfirmedFoundGone
      ? 'during-deploy'
      : undefined;
  }
  return op.oldDeletedBeforeCreate === true ? 'before-create' : 'during-deploy';
}

export function earlyDeleteWhen(kind: 'before-create' | 'during-deploy'): string {
  return kind === 'before-create'
    ? 'deleted the old resource before creating its replacement'
    : 'deleted the old resource before the deploy succeeded';
}

export type PlannedEarlyDelete =
  | 'before-create'
  | 'during-deploy'
  | 'recreate'
  | 'on-collision'
  | 'may-before-create'
  | 'may-during-deploy';

export const PLANNED_EARLY_DELETE_CONSEQUENCE =
  "a failed deploy's rollback does not restore what AWS held for it beyond its recorded properties";

export function plannedEarlyDeleteNote(kind: PlannedEarlyDelete): string {
  if (kind === 'on-collision') {
    return (
      `if AWS refuses a second copy beside the old resource, the deploy deletes the old resource ` +
      `before creating its replacement, and then ${PLANNED_EARLY_DELETE_CONSEQUENCE}`
    );
  }
  if (kind === 'may-before-create' || kind === 'may-during-deploy') {
    const when =
      kind === 'may-during-deploy'
        ? 'before the deploy succeeds'
        : 'before creating its replacement';
    return (
      `the deploy deletes the old resource ${when} unless a value marked ` +
      `"may require replacement" moves (then it creates the replacement first), ` +
      `and if it deletes first, ${PLANNED_EARLY_DELETE_CONSEQUENCE}`
    );
  }
  const when =
    kind === 'during-deploy'
      ? 'deletes the old resource before the deploy succeeds'
      : kind === 'recreate'
        ? 'deletes the old resource before creating its replacement (unless the replacement takes another name)'
        : 'deletes the old resource before creating its replacement';
  return `the deploy ${when}, so ${PLANNED_EARLY_DELETE_CONSEQUENCE}`;
}
