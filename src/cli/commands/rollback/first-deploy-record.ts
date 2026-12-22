import {
  STATE_SCHEMA_VERSION_CURRENT,
  stackInstanceIdCarriedFrom,
  type StackState,
} from '../../../types/state.js';
import type { RollbackJournal } from '../../../types/rollback-journal.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import { cdkdRemedy, plainOrDescribed, proseQuoted } from '../../../utils/pasteable-command.js';
import { safe, safeStack } from './render.js';

export interface ReplayRecord {
  state: StackState;
  /** `undefined` only for the empty record: its first save creates state.json. */
  etag: string | undefined;
  divergentBodyRegion?: unknown;
}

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
    // An in-flight CREATE with no id may exist in AWS; replaying would drop its only traces
    // (journal, token ledger, instance id), so refuse.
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
      `(keys: ${safe(prefix)}/${safeStack(stackName)}/${safe(region)}/state.json ` +
      `and .../rollback-journal.json). ` +
      `State appears corrupted — inspect the bucket manually.`
  );
}
