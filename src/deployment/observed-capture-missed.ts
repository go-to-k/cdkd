/**
 * The marker is set when the record is built and cleared only by the success-path drain, so failed
 * or killed deploys persist it.
 */
import type { Logger } from '../types/config.js';
import type { ResourceProvider } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { displaySafe, safeMsg } from '../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';

export interface OwnWriteRead {
  task: Promise<unknown>;
  missed: { value: boolean };
}

export function captureMissedOf(record: ResourceState): boolean {
  return record.observedCaptureMissed === true && record.observedProperties === undefined;
}

export function stampObservedCaptureMissed(record: ResourceState, missed: boolean): void {
  if (missed && record.observedProperties === undefined) record.observedCaptureMissed = true;
  else delete record.observedCaptureMissed;
}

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
