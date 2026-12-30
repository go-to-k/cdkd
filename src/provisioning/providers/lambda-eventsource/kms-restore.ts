import { isRedactedRecordedValue } from '../../redacted-delete-address.js';

export interface MappingReplay {
  previousIsAttempted?: boolean;
  restoredObservedProperties: Readonly<Record<string, unknown>> | undefined;
  warn: (message: string) => void;
}

/**
 * CloudFormation keeps the live KMS key on removal; only a rollback revert sends one, where ''
 * selects the AWS-owned key.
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
