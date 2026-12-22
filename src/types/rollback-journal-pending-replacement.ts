/** Journal only tokens that pass this: one unreadable entry makes the whole journal unreadable. */
export function isJournalRequestToken(token: string): boolean {
  return /^[-A-Za-z0-9+/=]{1,128}$/.test(token);
}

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
