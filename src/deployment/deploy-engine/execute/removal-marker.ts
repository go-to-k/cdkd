/**
 * A removal's record leaves state only after its delete returns: the `destroyUnsettled` marker
 * names those records for the next deploy's existence reads, in case this one is killed.
 */
import { markerAfterRemovals, markerWithRemovals } from '../../../state/destroy-unsettled.js';
import type { ResourceState, StackState } from '../../../types/state.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import type { RemovalCleanup } from './cleanup-removals.js';

type MarkerHost = Pick<StackState, 'destroyUnsettled'>;

export class RemovalMarking {
  private prior: StackState['destroyUnsettled'];
  private marked = false;

  private readonly removals: RemovalCleanup;
  private readonly now: () => number;

  constructor(removals: RemovalCleanup, now: () => number = Date.now) {
    this.removals = removals;
    this.now = now;
  }

  get started(): boolean {
    return this.marked;
  }

  /**
   * Saves the marker before the first removal delete, one write per pass. A failed save sends no
   * removal delete: its records stay for the next deploy. Returns how many removals it kept.
   */
  async start(
    host: MarkerHost,
    owed: (logicalId: string, record: ResourceState) => boolean,
    save: () => Promise<void>,
    logger: { warn(message: string): void },
    stackName: string
  ): Promise<number> {
    const ids = this.removals.marks
      .filter(({ logicalId, record }) => owed(logicalId, record))
      .map(({ logicalId }) => logicalId);
    if (ids.length === 0) return 0;
    const prior = host.destroyUnsettled;
    const marker = markerWithRemovals(prior, ids, this.now());
    if (marker === undefined) return 0;
    host.destroyUnsettled = marker;
    try {
      await save();
    } catch (error) {
      setMarker(host, prior);
      const kept = this.removals.withhold();
      logger.warn(
        safeMsg`Could not record in the state of ${stackName} that its removed resources are being deleted, so its ${kept} removed resource(s) were not deleted: ${asIsMessage(describeAwsFailure(error).detail)}. The next 'cdkd deploy' deletes them.`
      );
      return kept;
    }
    this.prior = prior;
    this.marked = true;
    return 0;
  }

  /** The marker once the pass stops; `stillRunning` adds the deletes a force-quit cut off. */
  markerNow(
    resources: Record<string, unknown>,
    stillRunning: Iterable<string> = []
  ): StackState['destroyUnsettled'] {
    return markerAfterRemovals(
      this.prior,
      [...this.removals.progress.notGone, ...stillRunning],
      resources,
      this.now()
    );
  }

  settle(
    host: MarkerHost,
    resources: Record<string, unknown>,
    stillRunning?: Iterable<string>
  ): void {
    if (this.marked) setMarker(host, this.markerNow(resources, stillRunning));
  }
}

function setMarker(host: MarkerHost, marker: StackState['destroyUnsettled']): void {
  if (marker === undefined) delete host.destroyUnsettled;
  else host.destroyUnsettled = marker;
}
