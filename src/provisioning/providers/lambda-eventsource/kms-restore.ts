import { isRedactedRecordedValue } from '../../redacted-delete-address.js';

/** What a rollback revert hands `applyUpdate` (`UpdateContext.replayingState`). */
export interface MappingReplay {
  restoredObservedProperties: Readonly<Record<string, unknown>> | undefined;
  warn: (message: string) => void;
}

/**
 * go-to-k/cdkd#7538: the `KMSKeyArn` an update sends when the desired bag
 * does not declare `KmsKeyArn` but the previous side did, or `undefined` to
 * send nothing.
 *
 * A template that removes it sends nothing: CloudFormation keeps the live key
 * (real CloudFormation A/B on an SQS mapping with FilterCriteria kept; other
 * source kinds are inferred, not measured: the key encrypts the filter
 * criteria whatever the source, and `UpdateEventSourceMapping` keeps an
 * omitted `KMSKeyArn` on any kind). Only a
 * rollback revert sends anything — what AWS held after the RESTORED record's
 * deploy, from its `observedProperties`, where `readCurrentState` emits
 * `KmsKeyArn` only while a key is set: an absent one is the AWS-owned key,
 * which the empty string selects. No snapshot, or a redacted or malformed
 * value: send nothing and say so.
 */
export function removedKmsKeyArn(
  replay: MappingReplay | undefined,
  logicalId: string
): string | undefined {
  if (replay === undefined) return undefined;
  const snapshot = replay.restoredObservedProperties;
  if (snapshot !== undefined) {
    const observed = snapshot['KmsKeyArn'];
    if (observed === undefined || observed === '') return '';
    if (typeof observed === 'string' && !isRedactedRecordedValue(observed)) {
      return observed;
    }
  }
  replay.warn(
    `${logicalId} (AWS::Lambda::EventSourceMapping): the restored template declares no ` +
      `KmsKeyArn and cdkd recorded no usable pre-deploy reading of it, so the live key the ` +
      `failed deploy applied stays. Declare KmsKeyArn to set it.`
  );
  return undefined;
}
