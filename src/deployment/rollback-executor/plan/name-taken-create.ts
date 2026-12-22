import type { FailedOperation } from '../types.js';
import { shownLogicalId } from '../messages.js';
import { failedCreateRecordedNoPhysicalId } from './failed-ops.js';

export function createRefusedForTakenName(op: FailedOperation): boolean {
  return failedCreateRecordedNoPhysicalId(op) && op.nameTakenAtCreate === true;
}

export function createRefusedForOwnHeldName(op: FailedOperation): boolean {
  return createRefusedForTakenName(op) && op.nameHeldBy !== undefined;
}

export function nameTakenCreateNote(op: FailedOperation): string {
  // No own holder: the name collision may be the SDK retry of this create's lost response, so it
  // may have made something.
  if (op.nameHeldBy === undefined) {
    return (
      'AWS refused its create because another resource already holds its name, and cdkd ' +
      'recorded no resource for it; the holder may still be one an earlier attempt of this ' +
      'create made before its response was lost, so confirm who holds the name before deleting it'
    );
  }
  const holder = shownLogicalId(op.nameHeldBy);
  return (
    'AWS refused its create because another resource already holds its name, so nothing was ' +
    `created and there is nothing of it to revert or delete. This stack's ${holder} holds that name — a construct moved or renamed keeps its ` +
    `explicit name under a new logical id. Do not delete or import that resource: it is already ` +
    `this stack's. Keep the construct's old logical id, or give the new ` +
    `resource another name`
  );
}
