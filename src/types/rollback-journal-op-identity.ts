import type { ImportedResourceMark, RollbackJournalSegment } from './rollback-journal.js';

/**
 * Every path that plans or replays journal ops must split through this first; `except` (--orphan
 * ids) are never set aside.
 */
export function splitImportedOps<T extends JournalOpIdentitySource>(
  ops: readonly T[],
  segment: Pick<RollbackJournalSegment, 'importedResources'>,
  except: ReadonlySet<string> = new Set()
): { replay: T[]; imported: T[]; displaced: T[] } {
  const marks = segment.importedResources ?? [];
  const replay: T[] = [];
  const imported: T[] = [];
  const displaced: T[] = [];
  for (const op of ops) {
    const ofId = except.has(op.logicalId) ? [] : marks.filter((m) => m.logicalId === op.logicalId);
    if (ofId.length === 0) replay.push(op);
    // A replacement that kept its old resource must not be silently adopted.
    else if (ofId.some((m) => isMarkFor(m, op)) && retainedOldPhysicalId(op) === undefined) {
      imported.push(op);
    } else displaced.push(op);
  }
  return { replay, imported, displaced };
}

export interface JournalOpIdentitySource {
  logicalId: string;
  resourceType: string;
  changeType?: string | undefined;
  physicalId?: string | undefined;
  previousResourceType?: string | undefined;
  oldResourceRetained?: boolean | undefined;
  oldResourceMaySurvive?: string | undefined;
  previousState?: { physicalId?: unknown; resourceType?: unknown } | undefined;
}

/** Whether the failed replacement had sent the old resource's delete. */
export type ReplacementAttempt = 'old-untouched' | 'old-delete-sent';

export function journalOpPhysicalId(op: JournalOpIdentitySource): string | undefined {
  if (op.physicalId !== undefined) return op.physicalId;
  const prev = op.previousState?.physicalId;
  return op.changeType === 'DELETE' && typeof prev === 'string' && prev !== '' ? prev : undefined;
}

/** Absent oldResourceRetained counts as kept: warn rather than adopt silently. */
export function retainedOldPhysicalId(op: JournalOpIdentitySource): string | undefined {
  if (op.changeType !== 'UPDATE') return undefined;
  const prev = op.previousState?.physicalId;
  if (typeof prev !== 'string' || prev === '') return undefined;
  const prevType = op.previousState?.resourceType;
  const oldType =
    op.previousResourceType ??
    (typeof prevType === 'string' && prevType !== '' ? prevType : undefined);
  const distinct =
    prev !== journalOpPhysicalId(op) || (oldType !== undefined && oldType !== op.resourceType);
  if (!distinct) return undefined;
  return op.oldResourceRetained !== false || op.oldResourceMaySurvive !== undefined
    ? prev
    : undefined;
}

/**
 * A replacement's OLD id is deliberately not matched: the NEW resource would be left running
 * silently.
 */
export function isMarkFor(mark: ImportedResourceMark, op: JournalOpIdentitySource): boolean {
  const own = journalOpPhysicalId(op);
  return (
    own !== undefined &&
    mark.logicalId === op.logicalId &&
    mark.physicalId === own &&
    mark.resourceType === op.resourceType
  );
}
