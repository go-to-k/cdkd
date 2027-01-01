import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';
import { safeMsg } from '../../utils/display-safe.js';
import { isInterruptedWaitError, startInterruptWatch } from '../interrupt-watch.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { ccPollCapMs } from '../slow-cc-operation-timeouts.js';
import { patchTouchedTopLevelKeys } from './failed-update-marks.js';
import { handlerVerdict } from './handler-settle.js';
import type { CcModelReadOutcome } from './read.js';
import { showsDesired } from './unapplied-update.js';

type Bag = Readonly<Record<string, unknown>>;

export const REPLICATION_INSTANCE_TYPE = 'AWS::DMS::ReplicationInstance';
/** A failure sooner than this is the handler's answer, not the end of its wait (about 640 s). */
const HANDLER_WAIT_MS = 5 * 60_000;
const UNAPPLIED_RESENDS = 2;

function interrupted(): boolean {
  const watch = startInterruptWatch('the re-send');
  try {
    return watch.isInterrupted();
  } finally {
    watch.dispose();
  }
}

function holds(key: string, desired: unknown, live: unknown): boolean {
  // AWS reads back its own tags too, and the full version for a shortened one.
  if (key === 'Tags' || live === undefined) return true;
  if (key === 'EngineVersion' && typeof desired === 'string' && typeof live === 'string') {
    return `${live}.`.startsWith(`${desired}.`);
  }
  return showsDesired(desired, live);
}

async function readModel(read: () => Promise<CcModelReadOutcome>): Promise<Bag | undefined> {
  try {
    const outcome = await read();
    return 'model' in outcome ? outcome.model : undefined;
  } catch (error) {
    if (isInterruptedWaitError(error)) return undefined;
    throw error;
  }
}

/**
 * The update handler fails before DMS is done. A re-send meanwhile waits for DMS, which refuses it,
 * and the handler still reports success: only what AWS holds proves the change.
 */
export async function resendWhileInstanceChanges<T>(
  resourceType: string,
  ops: readonly JsonPatchOp[],
  send: () => Promise<T>,
  input: {
    readonly logicalId: string;
    readonly desired: Bag;
    readonly read: () => Promise<CcModelReadOutcome>;
    readonly info: (message: string) => void;
  }
): Promise<T> {
  if (resourceType !== REPLICATION_INSTANCE_TYPE) return send();
  const { logicalId, desired } = input;
  const sent = patchTouchedTopLevelKeys(ops);
  // A rollback and a drift revert run under no resource deadline.
  const end = Date.now() + ccPollCapMs(resourceType, 'UPDATE', 0);
  let outlasted: unknown;
  let unapplied = 0;
  for (;;) {
    throwIfDeadlineExpired(outlasted);
    const start = Date.now();
    let done: T;
    try {
      done = await send();
    } catch (error) {
      if (
        handlerVerdict(error, 'UPDATE')?.ccErrorCode !== 'InternalFailure' ||
        Date.now() - start < HANDLER_WAIT_MS ||
        Date.now() >= end ||
        interrupted()
      )
        throw error;
      if (outlasted === undefined) {
        input.info(
          safeMsg`  ${logicalId} (${resourceType}): DMS still applies the change after Cloud Control stopped waiting for it; waiting on`
        );
      }
      outlasted = error;
      continue;
    }
    const live = await readModel(input.read);
    // An unread instance proves nothing, and a patch AWS already took is safe to send again.
    const missing = sent.filter(
      (key) =>
        desired[key] !== undefined && (live === undefined || !holds(key, desired[key], live[key]))
    );
    if (missing.length === 0) return done;
    const stopped = interrupted();
    if (stopped || unapplied === UNAPPLIED_RESENDS || Date.now() >= end) {
      // Only an instance seen busy refuses a change; otherwise AWS may spell the value its own way.
      if (outlasted !== undefined && (stopped || live !== undefined)) throw outlasted;
      return done;
    }
    unapplied++;
    input.info(
      safeMsg`  ${logicalId} (${resourceType}): AWS does not show the new ${missing.join(', ')} yet; sending the update again`
    );
  }
}
