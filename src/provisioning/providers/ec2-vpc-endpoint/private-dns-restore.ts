import { safeMsg } from '../../../utils/display-safe.js';
import { readBoolean } from './shape.js';

export interface PrivateDnsReplay {
  restoredObservedProperties: Readonly<Record<string, unknown>> | undefined;
}

/**
 * Removing PrivateDnsEnabled from a template keeps the live value (as CloudFormation does); only a
 * rollback revert restores one, from observedProperties.
 */
export function restoredPrivateDns(
  previousProperties: Readonly<Record<string, unknown>>,
  replay: PrivateDnsReplay | undefined,
  warn: (message: string) => void,
  logicalId: string
): boolean | undefined {
  if (replay === undefined) return undefined;
  const failed = readBoolean(previousProperties['PrivateDnsEnabled']);
  if (failed.kind !== 'usable') return undefined;
  const observed = replay.restoredObservedProperties?.['PrivateDnsEnabled'];
  if (typeof observed === 'boolean') {
    return observed === failed.value ? undefined : observed;
  }
  warn(
    safeMsg`VPC endpoint ${logicalId}: the restored template declares no PrivateDnsEnabled and cdkd ` +
      `recorded no usable pre-deploy reading of it, so whatever private DNS setting the ` +
      `failed deploy left stays. Declare PrivateDnsEnabled to set it.`
  );
  return undefined;
}
