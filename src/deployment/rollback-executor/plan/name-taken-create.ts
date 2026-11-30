import type { FailedOperation } from '../types.js';
import { shownLogicalId } from '../messages.js';
import { failedCreateRecordedNoPhysicalId } from './failed-ops.js';

/**
 * go-to-k/cdkd#7367 (the class of go-to-k/cdkd#4356): a failed CREATE that
 * AWS refused because its name is already taken. The generic "if it was
 * partially created in AWS, delete it manually" advice would point at the
 * resource HOLDING the name — the stack's own, after a
 * construct rename keeps an explicit name under a new logical id.
 *
 * The verdict is recorded at failure time (`nameTakenAtCreate`), since a
 * later `cdkd rollback` reads only the journal: the error is not journaled.
 * A journal an older binary wrote lacks it and keeps the generic advice.
 */
export function createRefusedForTakenName(op: FailedOperation): boolean {
  return failedCreateRecordedNoPhysicalId(op) && op.nameTakenAtCreate === true;
}

/**
 * A {@link createRefusedForTakenName} op whose name THIS stack's own record
 * holds: provably nothing was created, so the revert has nothing to do.
 */
export function createRefusedForOwnHeldName(op: FailedOperation): boolean {
  return createRefusedForTakenName(op) && op.nameHeldBy !== undefined;
}

/**
 * What every site that would advise a manual delete of a failed CREATE says
 * instead for a {@link createRefusedForTakenName} op (it says nothing was
 * created only when this stack's own record holds the name, which this
 * create's attempts cannot have made): the deploy's settle,
 * the `--revert-failed` replay's skip, and `cdkd rollback`'s plan lines. One
 * clause, no leading capital and no trailing period, so each site frames it.
 */
export function nameTakenCreateNote(op: FailedOperation): string {
  // Without a holder of this stack's, a collision does not prove nothing was
  // made: AWS answers a replay of the create's own first request whose
  // response was lost the same way (the SDK's in-send retry, go-to-k/cdkd#6655).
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
