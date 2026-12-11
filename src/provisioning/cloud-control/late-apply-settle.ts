/**
 * go-to-k/cdkd#8098: an update that sends again a property an earlier Cloud
 * Control update left unsettled (`UpdateContext.unsettledProperties`: a
 * rollback revert, or the next deploy) is confirmed against AWS before it
 * counts as applied.
 *
 * Measured on `AWS::SSM::MaintenanceWindow` (us-east-1): a write becomes
 * visible to reads 13-43 s after Cloud Control reports SUCCESS, and the
 * handler's own read-modify-write reads the same lagging model. So a revert
 * (or a next deploy) sent while the earlier write is still pending sees the old value,
 * finds nothing to change and makes no service call (CloudTrail: no
 * `UpdateMaintenanceWindow`), and the pending write lands afterwards. No
 * single read can tell "restored" from "the forward write has not landed yet":
 * only time can. The update therefore polls the read model until every such
 * property has shown the sent value for {@link LATE_APPLY_STABLE_MS}
 * (longer than the measured lag), re-sending the update when a read shows
 * another value a stable window after the last send, and fails, naming the properties, when that does not happen
 * within {@link LATE_APPLY_BOUND_MS}: the update then fails, the record keeps
 * the names, and a rollback keeps its journal, so the command can run again.
 *
 * Only an update of a record naming unsettled properties pays this wait,
 * which only a lagging read-back writes; an ordinary deploy does not.
 * Performance gave way to correctness here: an update (or a rollback) that
 * reports a value applied while an earlier write lands after it is the bug.
 */
import type { ResourceUpdateResult, UpdateContext } from '../../types/resource.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import type { IdLogSink } from './id-log.js';
import { InterruptedWaitError } from '../interrupt-watch.js';
import { waitUnlessInterrupted } from './handler-settle.js';
import { showsDesired } from './unapplied-update.js';

/** How long every unsettled property must keep showing the sent value. */
export const LATE_APPLY_STABLE_MS = 60_000;
/** The bound on the whole confirmation, re-sends included. */
export const LATE_APPLY_BOUND_MS = 300_000;
/** The pause between reads. */
export const LATE_APPLY_POLL_MS = 5_000;
/** The re-sends one confirmation may make. */
export const LATE_APPLY_MAX_RESENDS = 5;

export interface LateApplySettleInput {
  logicalId: string;
  resourceType: string;
  physicalId: string;
  /** The desired bag the update sent. */
  desired: Readonly<Record<string, unknown>>;
  context: UpdateContext | undefined;
  /** The update's own result. */
  first: ResourceUpdateResult;
  /** One read of the read model; undefined when it cannot be read. */
  read: () => Promise<Record<string, unknown> | undefined>;
  /** Send the update again (it re-sends every unsettled name). */
  resend: () => Promise<ResourceUpdateResult>;
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
  debug: (message: string) => void;
}

/**
 * The update's result once AWS has held the sent value of every unsettled
 * property for the stable window, without the names or the kept previous
 * values its own lagging read-back left on it. Throws when that does not
 * happen within the bound. Returns `first` as it is when no unsettled property
 * is declared.
 */
export async function confirmLateApplyRevert(
  input: LateApplySettleInput
): Promise<ResourceUpdateResult> {
  const { desired, context } = input;
  const names = [...(context?.unsettledProperties ?? [])].filter(
    (name) => desired[name] !== undefined
  );
  if (names.length === 0) return input.first;
  const now = input.now ?? Date.now;
  const start = now();
  let result = input.first;
  let heldSince: number | undefined;
  let resends = 0;
  // The update itself was a send: a value AWS shows before a send could land
  // is not yet evidence against it, so a re-send waits a stable window after
  // the last one (a re-send in flight would only restart the service's write).
  let lastSend = start;
  let off: string[] = names;
  for (;;) {
    const live = await input.read();
    off =
      live === undefined ? names : names.filter((name) => !showsDesired(desired[name], live[name]));
    const t = now();
    if (off.length === 0) {
      heldSince ??= t;
      if (t - heldSince >= LATE_APPLY_STABLE_MS) {
        input.debug(
          `${input.logicalId}: AWS held the sent ${names.join(', ')} for ${LATE_APPLY_STABLE_MS / 1000}s after ${resends} re-send(s) (go-to-k/cdkd#8098)`
        );
        // The confirmation supersedes the update's own lagging read-back.
        const { leftUnsettled: _left, effectiveProperties: _kept, ...rest } = result;
        return result.leftUnsettled === undefined ? result : rest;
      }
    } else {
      heldSince = undefined;
      if (
        resends < LATE_APPLY_MAX_RESENDS &&
        t - start < LATE_APPLY_BOUND_MS &&
        t - lastSend >= LATE_APPLY_STABLE_MS
      ) {
        resends += 1;
        input.debug(
          `${input.logicalId}: AWS shows ${off.join(', ')} other than the sent value; sending the update again (${resends}/${LATE_APPLY_MAX_RESENDS}, go-to-k/cdkd#8098)`
        );
        result = await input.resend();
        lastSend = now();
      }
    }
    if (now() - start >= LATE_APPLY_BOUND_MS) break;
    if (
      !(await waitUnlessInterrupted(input.sleep, LATE_APPLY_POLL_MS, 'the update confirmation'))
    ) {
      throw new InterruptedWaitError('the update confirmation');
    }
  }
  // Not retried by the caller: one confirmation already spent the bound.
  throw markNonRetryable(
    new ProvisioningError(
      `Failed to update ${input.logicalId}: Cloud Control accepted the update, but AWS did not hold the sent ` +
        `${(off.length > 0 ? off : names).join(', ')} for ${LATE_APPLY_STABLE_MS / 1000}s within ${LATE_APPLY_BOUND_MS / 1000}s ` +
        `(${resends} re-send(s); the service applies these changes after reporting success, go-to-k/cdkd#8098). ` +
        `The record keeps them unsettled; run the same ${context?.replayingState === true ? proseQuoted(cdkdRemedy('cdkd rollback')) : proseQuoted(cdkdRemedy('cdkd deploy'))} again once AWS has settled.`,
      input.resourceType,
      input.logicalId,
      input.physicalId
    )
  );
}

/**
 * {@link confirmLateApplyRevert} for `CloudControlProvider.update`: `run` is
 * the update itself, called once and again for each re-send.
 */
export async function confirmedUpdate(
  provider: {
    readCcResourceModel: (
      type: string,
      id: string,
      log: IdLogSink
    ) => Promise<Record<string, unknown> | undefined>;
    sleep: (ms: number) => Promise<void>;
  },
  ids: {
    logicalId: string;
    resourceType: string;
    physicalId: string;
    desired: Readonly<Record<string, unknown>>;
    context: UpdateContext | undefined;
    log: IdLogSink;
  },
  run: () => Promise<ResourceUpdateResult>
): Promise<ResourceUpdateResult> {
  return confirmLateApplyRevert({
    ...ids,
    first: await run(),
    read: () => provider.readCcResourceModel(ids.resourceType, ids.physicalId, ids.log),
    resend: run,
    sleep: (ms) => provider.sleep(ms),
    debug: (message) => ids.log.debug(message),
  });
}
