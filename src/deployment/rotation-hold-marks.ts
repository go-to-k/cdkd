import { decidedHeldRotationKey, heldRotationKey } from './credential-rotation-marks.js';
import { supersededResourcesOf } from './superseded-resources.js';
import type { S3StateBackend } from '../state/s3-state-backend.js';
import type { Logger } from '../types/config.js';
import type { StackState } from '../types/state.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { displayStackName, safeMsg } from '../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';

/** The access keys a state bag holds for readers. */
export function heldKeyIdsOf(state: Pick<StackState, 'supersededResources'>): Set<string> {
  const ids = new Set<string>();
  for (const entry of supersededResourcesOf(state)) {
    if (entry.heldForCredentialReaders !== undefined && typeof entry.state?.physicalId === 'string')
      ids.add(entry.state.physicalId);
  }
  return ids;
}

/**
 * Before each rollback save, marks in the journal every started rotation whose new key the bag
 * holds for readers: only a marked rotation stops a later operation when the save is lost.
 */
export function rotationHoldMarker(args: {
  backend: Pick<S3StateBackend, 'markRollbackJournalRotationHolds'>;
  stackName: string;
  region: string;
  ops: Iterable<unknown>;
  logger: Pick<Logger, 'warn'>;
}): (bag: Pick<StackState, 'supersededResources'>) => Promise<void> {
  const unmarked = new Set<string>();
  for (const op of args.ops) {
    const id = heldRotationKey(op);
    if (id !== undefined && decidedHeldRotationKey(op) === undefined) unmarked.add(id);
  }
  return async (bag) => {
    if (unmarked.size === 0) return;
    const ids = [...heldKeyIdsOf(bag)].filter((id) => unmarked.has(id));
    if (ids.length === 0) return;
    try {
      await args.backend.markRollbackJournalRotationHolds(args.stackName, args.region, ids);
      for (const id of ids) unmarked.delete(id);
    } catch (error) {
      // The save still runs: it records the hold itself, and only both failing leaves it unrecorded.
      args.logger.warn(
        safeMsg`Could not record in the rollback journal of ${displayStackName(args.stackName)} ` +
          safeMsg`that the rollback keeps access key(s) ${ids.join(', ')} for readers ` +
          safeMsg`(${describeAwsFailure(error).summary}). If the state save also fails, run ` +
          safeMsg`${proseQuoted(cdkdRemedy('cdkd rollback'))} again before any other command on this stack.`
      );
    }
  };
}
