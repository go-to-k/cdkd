/**
 * go-to-k/cdkd#8569: the provenance of a missing drift baseline.
 *
 * A record cdkd just wrote takes its `observedProperties` from the read right
 * after the write. When that read finds the resource missing or throws, the
 * record keeps no baseline, and `cdkd drift` then compares only the keys the
 * template sets. `ResourceState.observedCaptureMissed` says so, and every
 * writer and reader of it goes through this module.
 *
 * go-to-k/cdkd#8575: the marker is set when the record is BUILT after the
 * write ({@link baselinePendingField}) and cleared when the deploy's drain
 * installs the baseline. The drain runs on the success path only, so every
 * other save (a failed `--no-rollback` deploy's, an interrupted one's, the
 * per-resource saves a kill leaves behind) persists the marker by
 * construction, never a silently baseline-less record.
 */
import type { Logger } from '../types/config.js';
import type { ResourceProvider } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { displaySafe, safeMsg } from '../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';

/**
 * One read right after cdkd's own write, and whether it missed (found the
 * resource missing, or threw). The drain marks a missed read's record; any
 * baseline it installs clears the marker.
 */
export interface OwnWriteRead {
  task: Promise<unknown>;
  missed: { value: boolean };
}

/**
 * Whether drift may compare this record only against its template: the
 * marker is set AND no writer has installed a baseline since. Any writer that
 * installs one (a later capture, `cdkd state refresh-observed`,
 * `cdkd drift --accept`) moots the marker without having to clear it.
 */
export function captureMissedOf(record: ResourceState): boolean {
  return record.observedCaptureMissed === true && record.observedProperties === undefined;
}

/**
 * Record the outcome of a read taken right after cdkd's own write: `missed`
 * stamps the marker, a baseline installed clears it.
 */
export function stampObservedCaptureMissed(record: ResourceState, missed: boolean): void {
  if (missed && record.observedProperties === undefined) record.observedCaptureMissed = true;
  else delete record.observedCaptureMissed;
}

/**
 * The deploy's drain for a read right after cdkd's own write that installed
 * no baseline: stamps the marker when the read `missed`, and says so at
 * `warn`, since the record is otherwise saved silently without a baseline.
 */
export function settleOwnWriteRead(
  logger: Pick<Logger, 'warn'>,
  logicalId: string,
  record: ResourceState,
  missed: boolean
): void {
  stampObservedCaptureMissed(record, missed);
  if (record.observedCaptureMissed !== true) return;
  logger.warn(
    safeMsg`${displaySafe(logicalId)} (${displaySafe(record.resourceType)}): cdkd could not read it back right after writing it, ` +
      `so it has no drift baseline; 'cdkd drift' reports it as not fully compared until ` +
      safeMsg`${proseQuoted(cdkdRemedy('cdkd state refresh-observed'))} or the stack's next deploy ` +
      `captures one.`
  );
}

/**
 * go-to-k/cdkd#8575: the marker a record cdkd builds right after its own
 * create / update / replacement starts with, while its baseline is still
 * pending: exactly when the deploy will take one (observed capture on, a
 * provider that reads back, no import refusal standing). The drain replaces
 * it with the baseline, or keeps it when the read missed.
 */
export function baselinePendingField(
  options: { captureObservedState?: boolean },
  provider: Pick<ResourceProvider, 'readCurrentState'>,
  refused = false
): { observedCaptureMissed?: true } {
  return options.captureObservedState === true &&
    provider.readCurrentState !== undefined &&
    !refused
    ? { observedCaptureMissed: true }
    : {};
}
