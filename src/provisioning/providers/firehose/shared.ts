import type { DeliveryStreamEncryptionConfiguration } from '@aws-sdk/client-firehose';
import { holdsSecretDerivedEntry } from '../../iam-policy-targets.js';
import { isDeepStrictEqual } from 'node:util';

export const ENCRYPTION_KEY = 'DeliveryStreamEncryptionConfigurationInput';

export type EncryptionInputRead =
  | { kind: 'absent' }
  | { kind: 'usable'; keyType: string; keyArn?: string }
  | { kind: 'unusable' };

/**
 * Set `emptyIsAbsent` only for a recorded previous side or an AWS readback; a template or
 * replayed-state `{}` must never remove live encryption.
 */
export function readEncryptionInput(value: unknown, emptyIsAbsent: boolean): EncryptionInputRead {
  if (value === undefined || value === null) return { kind: 'absent' };
  if (typeof value !== 'object' || Array.isArray(value)) return { kind: 'unusable' };
  const block = value as Record<string, unknown>;
  if (emptyIsAbsent && Object.keys(block).length === 0) return { kind: 'absent' };
  const keyType = block['KeyType'];
  const keyArn = block['KeyArn'] || block['KeyARN'];
  if (typeof keyType !== 'string' || keyType.length === 0) return { kind: 'unusable' };
  if (keyArn !== undefined && keyArn !== null && keyArn !== '' && typeof keyArn !== 'string') {
    return { kind: 'unusable' };
  }
  return typeof keyArn === 'string' && keyArn.length > 0
    ? { kind: 'usable', keyType, keyArn }
    : { kind: 'usable', keyType };
}

export function sameEncryptionInput(
  next: unknown,
  nextRead: EncryptionInputRead,
  prev: unknown
): boolean {
  const b = readEncryptionInput(prev, true);
  if (nextRead.kind === 'unusable' || b.kind === 'unusable') {
    return JSON.stringify(next) === JSON.stringify(prev);
  }
  if (nextRead.kind === 'absent' || b.kind === 'absent') return nextRead.kind === b.kind;
  return nextRead.keyType === b.keyType && nextRead.keyArn === b.keyArn;
}

/** AWS reports no KeyARN for `AWS_OWNED_CMK`. */
export function encryptionMatches(
  live: DeliveryStreamEncryptionConfiguration | undefined,
  desired: { keyType: string; keyArn?: string }
): boolean {
  if (live?.Status !== 'ENABLED' || live.KeyType !== desired.keyType) return false;
  return desired.keyType !== 'CUSTOMER_MANAGED_CMK' || live.KeyARN === desired.keyArn;
}

/**
 * AWS may still report a KeyType beside DISABLED or ENABLING_FAILED; that is not encryption in
 * effect.
 */
export function liveEncryptionAsCfn(
  live: DeliveryStreamEncryptionConfiguration | undefined
): Record<string, unknown> {
  const status = live?.Status;
  if (status !== 'ENABLED' && status !== 'ENABLING' && status !== 'DISABLING_FAILED') return {};
  return {
    ...(live?.KeyARN !== undefined && { KeyARN: live.KeyARN }),
    ...(live?.KeyType !== undefined && { KeyType: live.KeyType }),
  };
}

export const ENCRYPTION_POLL_INTERVAL_MS = 5000;
export const ENCRYPTION_POLL_MAX_ATTEMPTS = 120;
/** Each re-send follows a full wait. More than one: a read ahead of AWS, or another switch. */
export const SETTLE_RESENDS = 5;

export const ACTIVE_POLL_INTERVAL_MS = 5000;
export const ACTIVE_POLL_MAX_ATTEMPTS = 360;
export const ACTIVE_DEADLINE_MARGIN_MS = 2000;

export const terminalEncryptionFailures = new WeakSet<object>();

/** Reading a malformed tag list as empty would untag every key the other side holds. */
export function isReadableTagList(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  return (
    Array.isArray(value) &&
    value.every(
      (t) =>
        typeof t === 'object' &&
        t !== null &&
        !Array.isArray(t) &&
        typeof (t as { Key?: unknown }).Key === 'string' &&
        (t as { Key: string }).Key.length > 0 &&
        // Refuse on both sides: Firehose rejects untagging a `{{resolve:...}}` key, so the update
        // never converges.
        !holdsSecretDerivedEntry((t as { Key: string }).Key)
    )
  );
}

/**
 * These Update shapes have no S3BackupMode; CloudFormation also succeeds and keeps the old mode,
 * so only warn.
 */
export const FIXED_BACKUP_MODE_DESTINATIONS: Readonly<
  Record<
    string,
    | 'ElasticsearchDestinationDescription'
    | 'AmazonopensearchserviceDestinationDescription'
    | 'AmazonOpenSearchServerlessDestinationDescription'
  >
> = {
  ElasticsearchDestinationConfiguration: 'ElasticsearchDestinationDescription',
  AmazonopensearchserviceDestinationConfiguration: 'AmazonopensearchserviceDestinationDescription',
  AmazonOpenSearchServerlessDestinationConfiguration:
    'AmazonOpenSearchServerlessDestinationDescription',
};

export const DEFAULT_OPENSEARCH_BACKUP_MODE = 'FailedDocumentsOnly';

export function unappliedS3BackupModeDestination(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  destKey: string | undefined,
  changedProperties: ReadonlySet<string> | undefined
): string | undefined {
  if (destKey === undefined || !Object.hasOwn(FIXED_BACKUP_MODE_DESTINATIONS, destKey)) {
    return undefined;
  }
  if (changedProperties !== undefined && !changedProperties.has(destKey)) return undefined;
  const desired = properties[destKey];
  const previous = previousProperties[destKey];
  if (!isPlainRecord(desired) || !isPlainRecord(previous)) return undefined;
  return isDeepStrictEqual(desired['S3BackupMode'], previous['S3BackupMode']) ? undefined : destKey;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const FIREHOSE_DELETE_POLL_INTERVAL_MS = 5_000;
export const FIREHOSE_DELETE_MAX_WAIT_MS = 10 * 60 * 1000;
