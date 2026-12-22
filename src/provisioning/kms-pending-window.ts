/** Every ScheduleKeyDeletion route must use this: CloudFormation's undeclared window is 30 days. */

export const KMS_DEFAULT_PENDING_WINDOW_DAYS = 30;

export function declaredKmsPendingWindow(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n >= 7 && n <= 30 ? n : undefined;
}

export function kmsPendingWindowDays(properties: Record<string, unknown> | undefined): number {
  return (
    declaredKmsPendingWindow(properties?.['PendingWindowInDays']) ?? KMS_DEFAULT_PENDING_WINDOW_DAYS
  );
}
