/** `readers`, left live in AWS by this run, read `logicalId`'s record at `physicalId`. Ids only. */
export interface LeftLiveRead {
  logicalId: string;
  physicalId: string;
  readers: string[];
  /** The copies a failure (not a policy) left live that read it: they hold a new copy's delete. */
  leftBy?: LeftLiveReaderCopy[];
}

/** A copy left live in AWS, by its logical id, physical id and type. */
export interface LeftLiveReaderCopy {
  logicalId: string;
  physicalId: string;
  resourceType: string;
  /** Only what tells it apart from another copy of its id: a shared id's scope, a handler's token. */
  scope?: Record<string, unknown>;
  provisionedBy?: 'sdk' | 'cc-api';
  /** On the copy's own entry: the logical ids it reads, or that its reads are unknown. */
  reads?: string[];
  readsUnknown?: true;
}

export function isLeftLiveReads(value: unknown): value is LeftLiveRead[] {
  const id = (v: unknown): boolean => typeof v === 'string' && v !== '';
  return (
    Array.isArray(value) &&
    value.every((read: unknown) => {
      if (typeof read !== 'object' || read === null) return false;
      const { logicalId, physicalId, readers, leftBy } = read as Record<string, unknown>;
      return (
        id(logicalId) &&
        id(physicalId) &&
        Array.isArray(readers) &&
        readers.every(id) &&
        (leftBy === undefined || (Array.isArray(leftBy) && leftBy.every(isReaderCopy)))
      );
    })
  );
}

export function isReaderCopy(value: unknown): value is LeftLiveReaderCopy {
  if (typeof value !== 'object' || value === null) return false;
  const { logicalId, physicalId, resourceType, scope, provisionedBy, reads, readsUnknown } =
    value as Record<string, unknown>;
  return (
    [logicalId, physicalId, resourceType].every((v) => typeof v === 'string' && v !== '') &&
    (scope === undefined ||
      (typeof scope === 'object' && scope !== null && !Array.isArray(scope))) &&
    (provisionedBy === undefined || provisionedBy === 'sdk' || provisionedBy === 'cc-api') &&
    (reads === undefined ||
      (Array.isArray(reads) && reads.every((v) => typeof v === 'string' && v !== ''))) &&
    (readsUnknown === undefined || readsUnknown === true)
  );
}

/** One entry per copy (logicalId, physicalId, resourceType), its reads unioned, sorted. */
export function mergedLeftLiveCopies(
  ...sources: (readonly LeftLiveReaderCopy[] | undefined)[]
): LeftLiveReaderCopy[] {
  const merged = new Map<string, LeftLiveReaderCopy>();
  for (const copy of sources.flatMap((source) => source ?? [])) {
    const key = JSON.stringify([copy.logicalId, copy.physicalId, copy.resourceType]);
    const had = merged.get(key);
    const unknown = had?.readsUnknown === true || copy.readsUnknown === true;
    const reads = [...new Set([...(had?.reads ?? []), ...(copy.reads ?? [])])].sort();
    merged.set(key, {
      logicalId: copy.logicalId,
      physicalId: copy.physicalId,
      resourceType: copy.resourceType,
      ...(unknown ? { readsUnknown: true as const } : { reads }),
    });
  }
  return [...merged.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, c]) => c);
}

/** One entry per (logicalId, physicalId), readers and reader copies unioned and sorted. */
export function mergedLeftLiveReads(
  ...sources: (readonly LeftLiveRead[] | undefined)[]
): LeftLiveRead[] {
  const merged = new Map<string, LeftLiveRead>();
  const copyOf = (c: LeftLiveReaderCopy): LeftLiveReaderCopy => ({
    logicalId: c.logicalId,
    physicalId: c.physicalId,
    resourceType: c.resourceType,
    ...(c.scope !== undefined && { scope: c.scope }),
    ...(c.provisionedBy !== undefined && { provisionedBy: c.provisionedBy }),
    ...(c.reads !== undefined && { reads: [...c.reads] }),
    ...(c.readsUnknown === true && { readsUnknown: true as const }),
  });
  for (const read of sources.flatMap((source) => source ?? [])) {
    const key = JSON.stringify([read.logicalId, read.physicalId]);
    const had = merged.get(key);
    const readers = [...new Set([...(had?.readers ?? []), ...read.readers])].sort();
    const copies = new Map(
      [...(had?.leftBy ?? []), ...(read.leftBy ?? [])].map((c) => [
        JSON.stringify(copyOf(c)),
        copyOf(c),
      ])
    );
    const leftBy = [...copies.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, c]) => c);
    merged.set(key, {
      logicalId: read.logicalId,
      physicalId: read.physicalId,
      readers,
      ...(leftBy.length > 0 && { leftBy }),
    });
  }
  return [...merged.values()];
}
