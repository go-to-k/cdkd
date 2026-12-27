/**
 * A replaced resource's record names the old resource until its successor's record is saved: the
 * `destroyUnsettled` marker names it from before the old delete is sent, so a deploy killed in
 * between leaves the next deploy a record to read in AWS first.
 */
import { markerWithRemovals } from '../../../state/destroy-unsettled.js';
import type { StackState } from '../../../types/state.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { markDeleteChangedNothing } from '../../../provisioning/delete-started.js';
import { markNonRetryable } from '../../retryable-errors.js';

const MARKER_UNSAVED = 'REPLACEMENT_MARKER_UNSAVED';

export function isReplacementMarkerUnsaved(error: unknown): boolean {
  return error instanceof CdkdError && error.code === MARKER_UNSAVED;
}

/** The save naming the delete did not land, so no delete was sent. */
export function replacementMarkerUnsaved(
  by: 'replacement' | 'rollback',
  stackName: string,
  logicalId: string,
  error: unknown
): CdkdError {
  const detail = asIsMessage(describeAwsFailure(error).detail);
  return markDeleteChangedNothing(
    markNonRetryable(
      new CdkdError(
        by === 'rollback'
          ? safeMsg`Could not record in the state of ${stackName} that the rollback deletes a resource ${logicalId} names, so it was not deleted: ${detail}. State keeps its record.`
          : safeMsg`Could not record in the state of ${stackName} that the replacement of ${logicalId} deletes its old resource, so it was not deleted: ${detail}. Re-run the deploy.`,
        MARKER_UNSAVED
      )
    )
  );
}

type MarkerHost = Pick<StackState, 'destroyUnsettled'>;

/** `onStart` runs as the save builds its body: the ids pending then are the ones it writes. */
export type MarkerSave = (onStart: () => void) => Promise<void>;

export class ReplacementDeleteMarking {
  private host: MarkerHost | undefined;
  private save: MarkerSave | undefined;
  private stackName = '';
  private by: 'replacement' | 'rollback' = 'replacement';
  private prior: StackState['destroyUnsettled'];
  private since: number | undefined;
  private readonly pending = new Set<string>();
  private readonly durable = new Set<string>();
  private readonly repointed = new Set<string>();
  private readonly waiting = new Map<string, number>();
  private queued: Promise<void> | undefined;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** Every state save of the deploy spreads `host`'s marker. */
  bind(
    host: MarkerHost,
    save: MarkerSave,
    stackName: string,
    by: 'replacement' | 'rollback' = 'replacement'
  ): void {
    this.host = host;
    this.save = save;
    this.stackName = stackName;
    this.by = by;
    this.prior = host.destroyUnsettled;
  }

  get marked(): ReadonlySet<string> {
    return this.pending;
  }

  /**
   * Resolves once a saved marker names `logicalId`: one write per batch of replacements, none for
   * an id already saved. A failed save throws and the caller sends no delete.
   */
  async beforeOldDelete(logicalId: string): Promise<void> {
    if (this.host === undefined || this.save === undefined) return;
    this.pending.add(logicalId);
    this.since ??= this.now();
    this.apply();
    if (this.durable.has(logicalId)) return;
    if (this.host.destroyUnsettled === this.prior) return;
    this.waiting.set(logicalId, (this.waiting.get(logicalId) ?? 0) + 1);
    try {
      await (this.queued ?? this.startSave());
    } catch (error) {
      // A save that named the id already landed: the delete may go.
      if (this.durable.has(logicalId)) return;
      // Another wait for this id still stands behind its delete.
      if (this.waiting.get(logicalId) === 1) {
        this.pending.delete(logicalId);
        this.apply();
      }
      throw replacementMarkerUnsaved(this.by, this.stackName, logicalId, error);
    } finally {
      const left = (this.waiting.get(logicalId) ?? 1) - 1;
      if (left === 0) this.waiting.delete(logicalId);
      else this.waiting.set(logicalId, left);
    }
  }

  /** A clean rollback recorded a live resource under each id: no suspicion of those records stands. */
  dropSuspects(logicalIds: Iterable<string>): void {
    if (this.host === undefined) return;
    for (const logicalId of logicalIds) {
      this.pending.delete(logicalId);
      this.repointed.delete(logicalId);
      this.durable.delete(logicalId);
      this.prior = withoutSuspect(this.prior, logicalId);
    }
    this.apply();
  }

  /** A saved record names the successor of `logicalId` while its old delete runs unmarked. */
  noteRepointed(logicalId: string, repointed = true): void {
    if (repointed) this.repointed.add(logicalId);
    else this.repointed.delete(logicalId);
  }

  get canSave(): boolean {
    return this.save !== undefined;
  }

  /** Resolves once the state as it stands is saved; `undefined` when no save is bound. */
  saveNow(): Promise<void> | undefined {
    return this.save?.(() => undefined);
  }

  /**
   * The record no longer names a resource this deploy may have deleted: its successor's record is
   * in, or the delete was proven not sent or not taken. `replaced` also drops an earlier run's
   * suspicion, which named the record replaced.
   */
  settle(logicalId: string, replaced = false): void {
    const repointed = this.repointed.delete(logicalId);
    if (!this.pending.delete(logicalId) && !repointed) return;
    this.durable.delete(logicalId);
    if (replaced) this.prior = withoutSuspect(this.prior, logicalId);
    this.apply();
  }

  private startSave(): Promise<void> {
    let written: string[] = [];
    const slot: { save?: Promise<void> } = {};
    const leave = (): void => {
      if (slot.save !== undefined && this.queued === slot.save) this.queued = undefined;
    };
    let started = false;
    slot.save = this.save!(() => {
      started = true;
      leave();
      written = [...this.pending];
    }).then(() => {
      for (const id of written) if (this.pending.has(id)) this.durable.add(id);
    });
    if (!started) this.queued = slot.save;
    slot.save.catch(leave);
    return slot.save;
  }

  private apply(): void {
    const host = this.host;
    if (host === undefined) return;
    const marker =
      this.pending.size === 0
        ? this.prior
        : (markerWithRemovals(this.prior, this.pending, this.since ?? this.now()) ?? this.prior);
    if (marker === undefined) delete host.destroyUnsettled;
    else host.destroyUnsettled = marker;
  }
}

function withoutSuspect(
  marker: StackState['destroyUnsettled'],
  logicalId: string
): StackState['destroyUnsettled'] {
  const inFlight: unknown = (marker as { inFlight?: unknown } | undefined)?.inFlight;
  if (!Array.isArray(inFlight) || !inFlight.includes(logicalId)) return marker;
  const left = inFlight.filter((id) => id !== logicalId);
  if (left.length === 0) return undefined;
  return { ...marker!, inFlight: left };
}
