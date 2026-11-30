import {
  STATE_SCHEMA_VERSION_CURRENT,
  stackInstanceIdCarriedFrom,
  type StackState,
} from '../../../types/state.js';
import type { RollbackJournal } from '../../../types/rollback-journal.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import { cdkdRemedy, plainOrDescribed, proseQuoted } from '../../../utils/pasteable-command.js';
import { safe, safeStack } from './render.js';

/** The record `cdkd rollback` replays over: the loaded one, or a first deploy's empty one. */
export interface ReplayRecord {
  state: StackState;
  /** `undefined` only for the empty record: its first save creates `state.json`. */
  etag: string | undefined;
  divergentBodyRegion?: unknown;
}

/**
 * The record a rollback replays over (go-to-k/cdkd#7421). A journal with no
 * `state.json` beside it is refused as corrupted, except when EVERY segment is
 * the stack's first deploy: a force-quit before that deploy's first state save
 * landed (its first resources all still in flight, or the save failed) leaves
 * exactly that, and the deploy prints `cdkd rollback` as the way back. Its
 * record is then the empty one the deploy started from, with the stack
 * instance id the deploy wrote ahead of its first create, so a re-create's
 * name and a later deploy derive in the same lifetime.
 */
export async function recordForReplay(
  backend: Pick<S3StateBackend, 'readStackInstanceSibling'>,
  stateData: ReplayRecord | null,
  journal: Pick<RollbackJournal, 'segments'>,
  stackName: string,
  region: string,
  prefix: string
): Promise<ReplayRecord> {
  if (stateData) return stateData;
  if (journal.segments.length > 0 && journal.segments.every((s) => s.initialDeploy === true)) {
    // A CREATE caught in flight with no resource reported may still have made
    // one. The journal, the create-token ledger and the write-ahead stack
    // instance id are then the only trace of it, and a replay would pop the
    // first and delete the other two with the empty record. Refuse, leaving
    // all three, so `cdkd deploy` resumes the stack and takes back what it can.
    const unknown = journal.segments.flatMap((s) =>
      (s.failedOperations ?? []).filter(
        (op) => op.changeType === 'CREATE' && (op.physicalId === undefined || op.physicalId === '')
      )
    );
    if (unknown.length > 0) {
      throw new Error(
        `The first deploy of ${plainOrDescribed(stackName, 'stack name')} ` +
          `(${plainOrDescribed(region, 'region')}) stopped before it recorded any resource, while ` +
          `${unknown.length} create(s) were in flight whose outcome is unknown ` +
          `(${unknown.map((op) => safe(op.logicalId)).join(', ')}). The rollback cannot tell what they ` +
          `made, so it leaves the stack as it is. Run ${proseQuoted(cdkdRemedy('cdkd deploy'))} again to ` +
          `finish the stack: it takes back what it can and prints how to adopt the rest.`
      );
    }
    const stackInstanceId = await backend.readStackInstanceSibling(stackName, region);
    return {
      state: {
        version: STATE_SCHEMA_VERSION_CURRENT,
        stackName,
        region,
        resources: {},
        outputs: {},
        ...stackInstanceIdCarriedFrom(
          stackInstanceId === undefined ? undefined : { stackInstanceId }
        ),
        lastModified: Date.now(),
      },
      etag: undefined,
    };
  }
  throw new Error(
    `Rollback journal exists for ${safeStack(stackName)} (${safe(region)}) but its state.json is missing ` +
      // Rendered SEGMENT BY SEGMENT, not as one pre-joined string: this
      // key is the operator's only route to the record the sentence says
      // is corrupted, and joining first put the whole path under the
      // 255-code-point identifier default -- cutting it mid-path for
      // exactly the deep nested-stack names this file widens the cap for.
      `(keys: ${safe(prefix)}/${safeStack(stackName)}/${safe(region)}/state.json ` +
      `and .../rollback-journal.json). ` +
      `State appears corrupted — inspect the bucket manually.`
  );
}
