import { safeMsg } from '../utils/display-safe.js';

const EXTENDED = 'ExtendedS3DestinationConfiguration';
const LEGACY = 'S3DestinationConfiguration';

const S3_SHAPE_MEMBERS: ReadonlySet<string> = new Set([
  'BucketARN',
  'BufferingHints',
  'CloudWatchLoggingOptions',
  'CompressionFormat',
  'EncryptionConfiguration',
  'ErrorOutputPrefix',
  'Prefix',
  'RoleARN',
]);

/** Names the extended-only members a switch to the legacy shape leaves live. */
export function s3SwitchKeepsWarning(
  logicalId: string,
  previousExtended: Readonly<Record<string, unknown>>
): string | undefined {
  const kept = Object.keys(previousExtended).filter((key) => {
    const value = previousExtended[key];
    const disabled =
      typeof value === 'object' &&
      value !== null &&
      (value as Record<string, unknown>)['Enabled'] === false;
    return !S3_SHAPE_MEMBERS.has(key) && !disabled;
  });
  if (kept.length === 0) return undefined;
  return safeMsg`${logicalId} (AWS::KinesisFirehose::DeliveryStream): the switch to S3DestinationConfiguration leaves ${kept.join(', ')} of the previous ExtendedS3DestinationConfiguration in effect, since the legacy shape cannot express them. Switch back to ExtendedS3DestinationConfiguration to change them, or replace the stream.`;
}

/** The same warning for a Cloud Control update, from its two property bags. */
export function ccS3SwitchKeepsWarning(
  logicalId: string,
  resourceType: string,
  desired: Readonly<Record<string, unknown>>,
  previous: Readonly<Record<string, unknown>>
): string | undefined {
  if (resourceType !== 'AWS::KinesisFirehose::DeliveryStream') return undefined;
  const extended = previous[EXTENDED];
  if (desired[LEGACY] === undefined || desired[EXTENDED] !== undefined) return undefined;
  if (extended === null || typeof extended !== 'object') return undefined;
  return s3SwitchKeepsWarning(logicalId, extended as Record<string, unknown>);
}
