const ACCESS_KEY = 'AWS::IAM::AccessKey';

type Row = { state?: { physicalId?: unknown } | null; heldForCredentialReaders?: unknown } | null;

export function isHeldRow(row: unknown): boolean {
  return (row as Row)?.heldForCredentialReaders !== undefined;
}

/**
 * The access keys `state` records both as a row's current key and as held for readers: a rollback
 * saved the hold before its first step and never saved its result. Reads a malformed state
 * leniently.
 */
export function heldAndCurrentKeyIds(state: unknown): Set<string> {
  const { resources, supersededResources } = (state ?? {}) as Record<string, unknown>;
  const both = new Set<string>();
  if (!Array.isArray(supersededResources)) return both;
  const held = new Set<unknown>(
    supersededResources.filter(isHeldRow).map((row) => (row as Row)?.state?.physicalId)
  );
  if (held.size === 0 || resources === null || typeof resources !== 'object') return both;
  for (const record of Object.values(resources as Record<string, unknown>)) {
    const r = record as { resourceType?: unknown; physicalId?: unknown } | null | undefined;
    if (r?.resourceType !== ACCESS_KEY || typeof r.physicalId !== 'string') continue;
    if (held.has(r.physicalId)) both.add(r.physicalId);
  }
  return both;
}
