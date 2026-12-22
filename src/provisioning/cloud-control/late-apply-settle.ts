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
 * A name the update REMOVES (the desired side omits it) is confirmed the same
 * way (go-to-k/cdkd#8464): held once the read shows what a removal leaves —
 * the key absent or empty, at the type's schema `default`, as a measured
 * `REMOVED_OBJECT_CARRY` shape plus read-only members (#8797) — or, on a
 * rollback revert, the restored snapshot value a restore helper sends in its
 * place (`cc-cognito-removals.ts`). Before, such a name was never confirmed,
 * and a forward write still pending under the removal landed after it. A
 * removal AWS keeps by design (a measured `kept-cfn-parity` row of
 * `CC_TOP_LEVEL_REMOVALS`) is left out: no read would ever show it gone.
 *
 * Only an update of a record naming unsettled properties pays this wait,
 * which only a lagging read-back writes; an ordinary deploy does not.
 * Performance gave way to correctness here: an update (or a rollback) that
 * reports a value applied while an earlier write lands after it is the bug.
 */
import type { ResourceUpdateResult, UpdateContext } from '../../types/resource.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import type { IdLogSink } from './id-log.js';
import { markMovedIdentifier, previousAtMovedIdentifier } from './moved-identifier.js';
import { InterruptedWaitError } from '../interrupt-watch.js';
import { waitUnlessInterrupted } from './handler-settle.js';
import { isRefusedBeforeSend } from './update-live-read.js';
import { sameUncutValue, showsDesired } from './unapplied-update.js';
import { SEGMENT_TYPE, segmentTagBaseline, segmentTagsHeld } from './segment-tags.js';
import { OMICS_WORKFLOW_FIELDS, omicsTagBaseline, omicsTagsHeld } from './omics-workflow-update.js';
import { resolvedResourceTimeoutMs } from '../resource-timeout-registry.js';
import { CC_TOP_LEVEL_REMOVALS } from '../cc-top-level-removals.js';
import { TOP_LEVEL_DEFAULTS } from '../top-level-required.generated.js';
import { showsMeasuredRemovedShape } from '../cc-read-only-removal-proof.js';
import { isRedactedRecordedValue } from '../redacted-delete-address.js';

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
  let confirmed: Record<string, unknown> | undefined;
  if (effectiveProperties !== undefined) {
    confirmed = { ...effectiveProperties };
    // go-to-k/cdkd#8464: a confirmed removal leaves the key out.
    for (const name of names) {
      if (desired[name] === undefined) delete confirmed[name];
      else confirmed[name] = desired[name];
    }
  }
  return {
    ...rest,
    ...(confirmed !== undefined && { effectiveProperties: confirmed }),
    ...(left.length > 0 && { leftUnsettled: left }),
  };
}

/** Whether `value` holds nothing: absent, `null`, `''`, `[]` or `{}`. */
function holdsNothing(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value).length === 0;
  return false;
}

/**
 * go-to-k/cdkd#8464: the unsettled names `desired` omits that a read can show
 * removed: every one but a measured `kept-cfn-parity` row (AWS keeps the
 * value, as CloudFormation does) and a merge-semantics `Tags` (confirmed by
 * the segment-tag arm where it applies).
 */
export function confirmableRemovals(
  resourceType: string,
  desired: Readonly<Record<string, unknown>>,
  unsettled: ReadonlySet<string> | undefined
): string[] {
  const measured = CC_TOP_LEVEL_REMOVALS.get(resourceType);
  return [...(unsettled ?? [])].filter(
    (name) =>
      desired[name] === undefined &&
      name !== 'Tags' &&
      measured?.[name]?.verdict !== 'kept-cfn-parity'
  );
}

/**
 * go-to-k/cdkd#8464: does the read model's `live` value of a REMOVED `name`
 * show the removal: nothing there, the type's schema `default`, or (a rollback
 * revert) the usable restored snapshot value a restore helper sends instead?
 * A failed read is handled by the caller; any other value is the old one, or
 * a write landing after the removal.
 */
export function showsRemoved(
  resourceType: string,
  name: string,
  live: unknown,
  context: UpdateContext | undefined
): boolean {
  if (holdsNothing(live)) return true;
  if (showsMeasuredRemovedShape(resourceType, name, live)) return true;
  const defaults = TOP_LEVEL_DEFAULTS.get(resourceType);
  if (defaults !== undefined && Object.hasOwn(defaults, name)) {
    if (sameUncutValue(defaults[name], live)) return true;
  }
  const restored =
    context?.replayingState === true ? context.restoredObservedProperties : undefined;
  if (restored === undefined || !Object.hasOwn(restored, name)) return false;
  const observed = restored[name];
  return (
    !holdsNothing(observed) && !isRedactedRecordedValue(observed) && sameUncutValue(observed, live)
  );
}

/**
 * {@link showsDesired} for a declared name, except for a key the record's
 * snapshot proves the Cloud Control read returns
 * (`UpdateContext.restoredReadModelKeys`):
 *
 * - NOT shown when the read lacks it: its absence is a write still pending (a
 *   removal landing late under a revert's re-add, go-to-k/cdkd#8493, or under
 *   a deploy's, go-to-k/cdkd#8509), not a key the read model omits;
 * - on a rollback revert, shown when the read equals the restored snapshot's
 *   value, a read respelling the sent value (a YAML document read back as
 *   JSON) included. Never on a deploy, whose snapshot is the value before it.
 *
 * A read at a measured removal's written shape (`showsMeasuredRemovedShape`,
 * go-to-k/cdkd#8797) shows exactly a sent value of that same shape, read-only
 * members aside: the read may omit the emptied member (`Hardware` without
 * `Disks`), which the members-both-hold cut of {@link showsDesired} would
 * read as shown, and a restored snapshot at that shape proves nothing about
 * another sent shape.
 */
function showsSent(
  resourceType: string,
  name: string,
  sent: unknown,
  live: Record<string, unknown>,
  context: UpdateContext | undefined
): boolean {
  // Before the snapshot branch: a restored snapshot at the removed shape would
  // otherwise confirm a re-add of another shape. The sent value's read-only
  // members are dropped by the patch, so they are not compared.
  if (showsMeasuredRemovedShape(resourceType, name, live[name])) {
    return showsMeasuredRemovedShape(resourceType, name, sent);
  }
  if (context?.restoredReadModelKeys?.has(name) === true) {
    // An empty sent value is one a read model may leave out.
    if (live[name] === undefined && !holdsNothing(sent)) return false;
    // `sameUncutValue` is never true across a mask or a secret reference.
    const restored = context.restoredObservedProperties?.[name];
    if (
      context.replayingState === true &&
      live[name] !== undefined &&
      sameUncutValue(restored, live[name])
    ) {
      return true;
    }
  }
  return showsDesired(sent, live[name]);
}

/**
 * go-to-k/cdkd#8464: the previous side a re-send takes when removals are
 * confirmed: a removal the read does not show yet holds the live value, so
 * the patch carries its `remove` again; one it shows is left out, so no
 * `remove` names a key the read model no longer holds.
 */
function withRemovalsToResend(
  previous: Readonly<Record<string, unknown>> | undefined,
  removals: ReadonlySet<string>,
  off: readonly string[],
  live: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(previous ?? {}) };
  for (const name of removals) {
    if (off.includes(name) && live[name] !== undefined) out[name] = live[name];
    else delete out[name];
  }
  return out;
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
  // #8798: Omics tags settle by key too, against the baseline a failed update's additions extend.
  const omics = OMICS_WORKFLOW_FIELDS.has(input.resourceType);
  const segmentTags = (name: string) =>
    name === 'Tags' && (input.resourceType === SEGMENT_TYPE || omics);
  const removals = new Set(
    confirmableRemovals(input.resourceType, desired, context?.unsettledProperties)
  );
  const names = [...(context?.unsettledProperties ?? [])].filter(
    (name) => desired[name] !== undefined || segmentTags(name) || removals.has(name)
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
  let unmade = 0; // #8814: re-sends refused before they sent (a throttled model read)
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
        : live && omics
          ? omicsTagBaseline(input.previous ?? {}, live, desired, context)
          : undefined;
    // A failed read is never evidence that AWS holds the value.
    off =
      live === undefined
        ? names
        : names.filter((name) =>
            segmentTags(name)
              ? !(omics ? omicsTagsHeld : segmentTagsHeld)(
                  previous?.[name],
                  desired[name],
                  live[name]
                )
              : removals.has(name)
                ? !showsRemoved(input.resourceType, name, live[name], context)
                : !showsSent(input.resourceType, name, desired[name], live, context)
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
        // go-to-k/cdkd#8837: the read may have crossed --resource-timeout.
        throwIfDeadlineExpired();
        try {
          result = await input.resend(
            removals.size === 0
              ? previous
              : withRemovalsToResend(previous ?? input.previous, removals, off, live)
          );
          lastSend = now();
        } catch (error) {
          // #8814: the re-send needed a model it could not read, and sent nothing, so
          // nothing restarts the wait: the next poll tries again.
          if (!isRefusedBeforeSend(error)) throw error;
          resends -= 1;
          unmade += 1;
          input.debug(
            `${input.logicalId}: the re-send was not made: the model it needs was still throttled (go-to-k/cdkd#8814)`
          );
        }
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
    `(${resends} re-send(s)${unmade > 0 ? `; ${unmade} more not made, the model read each needs still throttled after retries (go-to-k/cdkd#8814)` : ''}; ` +
    `the service applies these changes after reporting success, go-to-k/cdkd#8098)`;
  const accept = proseQuoted(cdkdRemedy('cdkd drift', '--accept'));
  // go-to-k/cdkd#8464: a removal has no spelling to fix; AWS keeping the value is the case.
  const removed = unheld.filter((name) => removals.has(name));
  const removedAdvice = `AWS still holds the removed ${removed.join(', ')}; if AWS keeps ${removed.length === 1 ? 'it' : 'them'} when removed, record what it holds with ${accept}.`;
  const sentAdvice = `If the template spells a value AWS normalizes, use AWS's spelling; if AWS never applies this value, record what it holds with ${accept}.`;
  const advice =
    removed.length === 0
      ? sentAdvice
      : removed.length === unheld.length
        ? removedAdvice
        : `${removedAdvice} ${sentAdvice}`;
  if (!replaying) {
    input.warn(
      `${what}. cdkd keeps them unsettled and sends them again on the next deploy. ${advice}`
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
        `${proseQuoted(cdkdRemedy('cdkd rollback'))} again once AWS has settled. ${advice}`,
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
  run: (previous?: Record<string, unknown>, physicalId?: string) => Promise<ResourceUpdateResult>
): Promise<ResourceUpdateResult> {
  // go-to-k/cdkd#8695: an update can move the identifier; the read and a re-send follow it.
  let current = ids.physicalId;
  const tracked = async (previous?: Record<string, unknown>) => {
    const moved = current !== ids.physicalId;
    const base = previous ?? (moved ? ids.previous : undefined);
    const result = await run(
      moved && base ? previousAtMovedIdentifier(ids.resourceType, base, ids.desired) : previous,
      current
    );
    current = result.physicalId;
    return result;
  };
  try {
    return await confirmLateApplyRevert({
      ...ids,
      first: await tracked(),
      read: () => provider.readCcResourceModel(ids.resourceType, current, ids.log),
      resend: tracked,
      sleep: (ms) => provider.sleep(ms),
      debug: (message) => ids.log.debug(message),
      warn: (message) => ids.log.warn(message),
    });
  } catch (error) {
    // go-to-k/cdkd#8701: a failure after an earlier send moved it carries the moved id.
    if (current === ids.physicalId) throw error;
    markMovedIdentifier(error, ids.logicalId, ids.resourceType, current);
    // A retry would address the id it moved off.
    throw error instanceof Error ? markNonRetryable(error) : error;
  }
}
