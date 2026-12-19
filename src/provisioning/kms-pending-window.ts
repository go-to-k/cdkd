/**
 * go-to-k/cdkd#8651: the waiting period every `ScheduleKeyDeletion` of a
 * template's KMS key (`AWS::KMS::Key`, `AWS::KMS::ReplicaKey`) sends. One
 * helper for every route that schedules one — `KMSProvider.delete`, and the
 * Cloud Control forward of a declared window (`write-only-delete-parameters`)
 * — so an undeclared window cannot mean 30 days on one route and 7 on
 * another.
 *
 * CloudFormation's default for an undeclared `PendingWindowInDays` is 30 days
 * (the `AWS::KMS::Key` documentation; measured on a CloudFormation stack
 * delete and on Cloud Control `DeleteResource`, #8640, #8651). A longer
 * window is the safer side of a destructive default: a key deleted by
 * mistake stays recoverable with `CancelKeyDeletion` until it ends.
 */

/** CloudFormation's (and KMS's) waiting period when the template declares none. */
export const KMS_DEFAULT_PENDING_WINDOW_DAYS = 30;

/**
 * A recorded `PendingWindowInDays` that KMS accepts (an integer from 7 to
 * 30), or its CloudFormation string form (`"7"` from a parameter); anything
 * else is `undefined`. CloudFormation's schema refuses another value at
 * create, so a record holding one never was a CloudFormation-accepted
 * window, and the default applies to it.
 */
export function declaredKmsPendingWindow(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n >= 7 && n <= 30 ? n : undefined;
}

/** The window a key deletion sends: the declared one, else CloudFormation's 30 days. */
export function kmsPendingWindowDays(properties: Record<string, unknown> | undefined): number {
  return (
    declaredKmsPendingWindow(properties?.['PendingWindowInDays']) ?? KMS_DEFAULT_PENDING_WINDOW_DAYS
  );
}
