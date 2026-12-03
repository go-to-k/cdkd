import type { SourceAccessConfiguration } from '@aws-sdk/client-lambda';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import type { MappingReplay } from './kms-restore.js';

/**
 * go-to-k/cdkd#7538: the `SourceAccessConfigurations` an update sends when the
 * desired bag does not declare them but the previous side did, or `undefined`
 * to send nothing.
 *
 * A template that removes them sends nothing: CloudFormation keeps the live
 * list (real CloudFormation A/B on a self-managed Kafka mapping: its
 * `UpdateEventSourceMapping` carried no `SourceAccessConfigurations` and the
 * VPC entries read back unchanged; other source kinds are inferred, not
 * measured: the same handler call names only the declared members). The `[]`
 * cdkd used to send is refused there ("At least one of the following fields
 * is required: VPC, Secret Key"). Only a rollback revert sends anything: what
 * AWS held after the RESTORED record's deploy, from its `observedProperties`
 * (`readCurrentState` emits the list for the kinds that take one, `[]` when
 * none is set). No snapshot, or a malformed or redacted entry: send nothing
 * and say so.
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
