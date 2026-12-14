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
 * another value a stable window after the last send. A read that fails never
 * counts as held. At the bound (5 minutes for a rollback, 3 for a deploy, at
 * most half an explicit `--resource-timeout`) a rollback revert fails, naming
 * the properties, and keeps its journal; a deploy warns and keeps them
 * unsettled, as #7099 did, so a value AWS never applies costs each later
 * deploy the bound and a warning naming `cdkd drift --accept`, never a failure.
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
import { SEGMENT_TYPE, segmentTagBaseline, segmentTagsHeld } from './segment-tags.js';
import { resolvedResourceTimeoutMs } from '../resource-timeout-registry.js';

/** How long every unsettled property must keep showing the sent value. */
export const LATE_APPLY_STABLE_MS = 60_000;
/** The bound on a rollback revert's confirmation, re-sends included. */
export const LATE_APPLY_BOUND_MS = 300_000;
/** The bound on a deploy's confirmation, which warns instead of failing. */
export const LATE_APPLY_DEPLOY_BOUND_MS = 180_000;
/** The pause between reads. */
export const LATE_APPLY_POLL_MS = 5_000;

export interface LateApplySettleInput {
  logicalId: string;
  resourceType: string;
  physicalId: string;
  /** The desired bag the update sent. */
  desired: Readonly<Record<string, unknown>>;
  previous?: Readonly<Record<string, unknown>>;
  context: UpdateContext | undefined;
  /** The update's own result. */
  first: ResourceUpdateResult;
  /** One read of the read model; undefined when it cannot be read. */
  read: () => Promise<Record<string, unknown> | undefined>;
  /** Send the update again (it re-sends every unsettled name). */
  resend: (previous?: Record<string, unknown>) => Promise<ResourceUpdateResult>;
  sleep: (ms: number) => Promise<void>;
  /** The interruptible pause; false on a Ctrl-C (tests inject it). */
  pause?: (ms: number) => Promise<boolean>;
  now?: () => number;
  debug: (message: string) => void;
  warn: (message: string) => void;
}

/** The confirmation's bound: a rollback's or a deploy's, at most half an explicit timeout. */
function boundMs(resourceType: string, replaying: boolean): number {
  const bound = replaying ? LATE_APPLY_BOUND_MS : LATE_APPLY_DEPLOY_BOUND_MS;
  const explicit = resolvedResourceTimeoutMs(resourceType);
  return explicit === undefined ? bound : Math.min(bound, Math.floor(explicit / 2));
}

/**
 * `result` with `names` confirmed: off its `leftUnsettled`, and at the sent
 * value in its `effectiveProperties`. A name the update's read-back flagged
 * that this confirmation did not cover stays.
 */
function withConfirmed(
  result: ResourceUpdateResult,
  names: readonly string[],
  desired: Readonly<Record<string, unknown>>
): ResourceUpdateResult {
  if (result.leftUnsettled === undefined) return result;
  const left = result.leftUnsettled.filter((name) => !names.includes(name));
  const { leftUnsettled: _left, effectiveProperties, ...rest } = result;
  return {
    ...rest,
    ...(effectiveProperties !== undefined && {
      effectiveProperties: {
        ...effectiveProperties,
        ...Object.fromEntries(names.map((name) => [name, desired[name]])),
      },
    }),
    ...(left.length > 0 && { leftUnsettled: left }),
  };
}

/**
 * The update's result once AWS has held the sent value of every unsettled
 * property for the stable window ({@link withConfirmed}). At the bound a
 * rollback revert throws; a deploy warns and returns the result with the
 * names still unsettled. Returns `first` as it is when no unsettled property
 * is declared.
 */
export async function confirmLateApplyRevert(
  input: LateApplySettleInput
): Promise<ResourceUpdateResult> {
  const { desired, context } = input;
  // Customer Profiles merges individual tag keys. A removal of the last
  // managed key must also settle, even if somebody else's tags remain.
  const segmentTags = (name: string) => name === 'Tags' && input.resourceType === SEGMENT_TYPE;
  const names = [...(context?.unsettledProperties ?? [])].filter(
    (name) => desired[name] !== undefined || segmentTags(name)
  );
  if (names.length === 0) return input.first;
  const replaying = context?.replayingState === true;
  const bound = boundMs(input.resourceType, replaying);
  const now = input.now ?? Date.now;
  const pause =
    input.pause ??
    ((ms: number) => waitUnlessInterrupted(input.sleep, ms, 'the update confirmation'));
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
    const previous =
      live && input.resourceType === SEGMENT_TYPE
        ? segmentTagBaseline(input.previous ?? {}, live, context)
        : undefined;
    // A failed read is never evidence that AWS holds the value.
    off =
      live === undefined
        ? names
        : names.filter((name) =>
            segmentTags(name)
              ? !segmentTagsHeld(previous?.[name], desired[name], live[name])
              : !showsDesired(desired[name], live[name])
          );
    const t = now();
    if (off.length === 0) {
      heldSince ??= t;
      if (t - heldSince >= LATE_APPLY_STABLE_MS) {
        input.debug(
          `${input.logicalId}: AWS held the sent ${names.join(', ')} for ${LATE_APPLY_STABLE_MS / 1000}s after ${resends} re-send(s) (go-to-k/cdkd#8098)`
        );
        return withConfirmed(result, names, desired);
      }
    } else {
      heldSince = undefined;
      if (live !== undefined && t - lastSend >= LATE_APPLY_STABLE_MS) {
        resends += 1;
        input.debug(
          `${input.logicalId}: AWS shows ${off.join(', ')} other than the sent value; sending the update again (re-send ${resends}, go-to-k/cdkd#8098)`
        );
        result = await input.resend(previous);
        lastSend = now();
      }
    }
    if (now() - start >= bound) break;
    if (!(await pause(LATE_APPLY_POLL_MS))) {
      throw new InterruptedWaitError('the update confirmation');
    }
  }
  const unheld = off.length > 0 ? off : names;
  const what =
    `Cloud Control accepted the update of ${input.logicalId}, but AWS did not hold the sent ` +
    `${unheld.join(', ')} for ${LATE_APPLY_STABLE_MS / 1000}s within ${bound / 1000}s ` +
    `(${resends} re-send(s); the service applies these changes after reporting success, go-to-k/cdkd#8098)`;
  const accept = proseQuoted(cdkdRemedy('cdkd drift', '--accept'));
  if (!replaying) {
    input.warn(
      `${what}. cdkd keeps them unsettled and sends them again on the next deploy. If the ` +
        `template spells a value AWS normalizes, use AWS's spelling; if AWS never applies this ` +
        `value, record what it holds with ${accept}.`
    );
    return {
      ...result,
      leftUnsettled: [...new Set([...(result.leftUnsettled ?? []), ...unheld])].sort(),
    };
  }
  // Not retried by the caller: one confirmation already spent the bound.
  throw markNonRetryable(
    new ProvisioningError(
      `Failed to restore ${input.logicalId}: ${what}. The record keeps them unsettled; run ` +
        `${proseQuoted(cdkdRemedy('cdkd rollback'))} again once AWS has settled. If the template spells a value AWS normalizes, ` +
        `use AWS's spelling; if AWS never applies this value, record what it holds with ${accept}.`,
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
    previous?: Readonly<Record<string, unknown>>;
    context: UpdateContext | undefined;
    log: IdLogSink;
  },
  run: (previous?: Record<string, unknown>) => Promise<ResourceUpdateResult>
): Promise<ResourceUpdateResult> {
  return confirmLateApplyRevert({
    ...ids,
    first: await run(),
    read: () => provider.readCcResourceModel(ids.resourceType, ids.physicalId, ids.log),
    resend: run,
    sleep: (ms) => provider.sleep(ms),
    debug: (message) => ids.log.debug(message),
    warn: (message) => ids.log.warn(message),
  });
}
