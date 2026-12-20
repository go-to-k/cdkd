/**
 * The Cloud Control request token shape the journal parser accepts. A writer
 * journals only a token that passes it: an unreadable journal costs every
 * entry (go-to-k/cdkd#3252).
 */
export function isJournalRequestToken(token: string): boolean {
  return /^[-A-Za-z0-9+/=]{1,128}$/.test(token);
}

/**
 * go-to-k/cdkd#8770: the parser's check of `FailedOperation.pendingReplacementOf`,
 * COMPUTED by the deploy engine beside a pending Cloud Control request (the
 * record a replacement's abandoned CREATE was replacing); the settle turns it
 * into the `replacedPhysicalId` pair. Split out of `rollback-journal.ts`
 * (its size cap).
 *
 * Returns `undefined` when the value is absent or valid; a `field` problem is
 * a malformed value, one without it a misplaced one.
 */
export function pendingReplacementOfProblem(
  value: unknown,
  pending: unknown
): { field?: string; text: string } | undefined {
  if (value === undefined) return undefined;
  const r = value as Record<string, unknown>;
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    typeof r['physicalId'] !== 'string' ||
    r['physicalId'] === '' ||
    typeof r['resourceType'] !== 'string' ||
    r['resourceType'] === '' ||
    (r['deleted'] !== undefined && r['deleted'] !== true)
  ) {
    return {
      field: 'pendingReplacementOf',
      text: 'an object with a non-empty physicalId and resourceType (and deleted: true) when present',
    };
  }
  if (pending === undefined) {
    return { text: 'pendingReplacementOf is only valid beside pendingCloudControlRequest.' };
  }
  return undefined;
}
