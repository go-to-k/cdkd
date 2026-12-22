import type { SourceAccessConfiguration } from '@aws-sdk/client-lambda';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import type { MappingReplay } from './kms-restore.js';

/**
 * CloudFormation keeps the live list on removal (`[]` is refused on Kafka); only a rollback revert
 * sends the old one.
 */
export function removedSourceAccessConfigurations(
  replay: MappingReplay | undefined,
  logicalId: string,
  kindTakesList: boolean
): SourceAccessConfiguration[] | undefined {
  if (replay === undefined) return undefined;
  const snapshot = replay.restoredObservedProperties;
  if (snapshot !== undefined) {
    const observed = snapshot['SourceAccessConfigurations'];
    if (observed === undefined) return kindTakesList ? [] : undefined;
    if (Array.isArray(observed) && observed.every(isUsableEntry)) {
      return observed as SourceAccessConfiguration[];
    }
  }
  replay.warn(
    `${logicalId} (AWS::Lambda::EventSourceMapping): the restored template declares no ` +
      `SourceAccessConfigurations and cdkd recorded no usable pre-deploy reading of them, so ` +
      `the live entries the failed deploy applied stay. Declare SourceAccessConfigurations to set them.`
  );
  return undefined;
}

function isUsableEntry(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false;
  const { Type, URI } = entry as Record<string, unknown>;
  return (
    typeof Type === 'string' &&
    typeof URI === 'string' &&
    !isRedactedRecordedValue(Type) &&
    !isRedactedRecordedValue(URI)
  );
}
