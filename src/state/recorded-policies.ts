const RECORD_FIELDS = ['deletionPolicy', 'updateReplacePolicy'] as const;

type PolicyField = (typeof RECORD_FIELDS)[number];

/** A symbol, so a spread copy keeps it and JSON never writes it. */
const ASSUMED = Symbol('policies assumed Retain');

/** Whether the record held `field` unsettled, read as `Retain`. */
export function policyAssumedRetain(record: object, field: PolicyField): boolean {
  const fields = record as { [ASSUMED]?: PolicyField[] } & Partial<Record<PolicyField, unknown>>;
  return fields[ASSUMED]?.includes(field) === true && fields[field] === 'Retain';
}

function settle(record: unknown): void {
  if (record === null || typeof record !== 'object') return;
  const fields = record as Record<string, unknown> & { [ASSUMED]?: PolicyField[] };
  for (const field of RECORD_FIELDS) {
    const value = fields[field];
    if (value === null || typeof value !== 'object') continue;
    fields[field] = 'Retain';
    fields[ASSUMED] = [...(fields[ASSUMED] ?? []), field];
  }
}

function rows(bag: unknown): unknown[] {
  return bag !== null && typeof bag === 'object' ? Object.values(bag) : [];
}

/**
 * An older cdkd recorded a policy intrinsic as it stood in the template. Its value is lost, and
 * every reader takes what is not `Retain` for "delete", so it reads as `Retain` until a deploy
 * records the real one.
 */
export function settleRecordedPolicies(state: unknown): void {
  const { resources, orphans, supersededResources } = (state ?? {}) as Record<string, unknown>;
  for (const row of rows(resources)) settle(row);
  // An old copy's own policy stays as recorded: the delete of the copy judges it.
  for (const row of [...rows(orphans), ...rows(supersededResources)]) {
    settle((row as { state?: unknown } | null)?.state);
  }
}

export function settleJournaledPolicies(journal: unknown): void {
  const fields = (journal ?? {}) as Record<string, unknown>;
  const { operations, failedOperations, segments } = fields;
  for (const op of [...rows(operations), ...rows(failedOperations)]) {
    settle((op as { previousState?: unknown } | null)?.previousState);
  }
  for (const segment of rows(segments)) settleJournaledPolicies(segment);
}
