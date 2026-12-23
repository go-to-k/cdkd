import { withSnapshotUnderDeclaredKeys } from '../../provisioning/readback-key-aliases.js';
import type { S3StateBackend } from '../s3-state-backend.js';
import {
  mayCarryCreateOnlyCredentialText,
  noteCreateOnlyCredentials,
} from '../../deployment/secret-redaction/create-only-credential-copies.js';
import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import {
  ROLLBACK_JOURNAL_VERSION,
  parseRollbackJournal,
  type ImportedResourceMark,
  type RollbackJournal,
  type RollbackJournalSegment,
} from '../../types/rollback-journal.js';
import type { FailedOperation } from '../../deployment/rollback-executor.js';
import {
  errorDetail,
  ROLLBACK_JOURNAL_OBJECT_DESCRIPTION,
  isNoSuchKey,
  carrySupersededIds,
  addSupersededIds,
} from './shared.js';

const ACCESS_KEY = 'AWS::IAM::AccessKey';

/** The access keys a journal keeps under a Retain policy (its failed ops), by key id. */
export function journalRetainedKeys(journal: unknown): Map<string, string> {
  const held = new Map<string, string>();
  const segments = (journal as { segments?: unknown } | null | undefined)?.segments;
  if (!Array.isArray(segments)) return held;
  for (const segment of segments as Array<{ failedOperations?: unknown } | null>) {
    const ops = segment?.failedOperations;
    if (!Array.isArray(ops)) continue;
    for (const op of ops as Array<Record<string, unknown> | null>) {
      const id = op?.['physicalId'];
      if (op?.['resourceType'] !== ACCESS_KEY || op['deletionPolicy'] !== 'Retain') continue;
      if (typeof id === 'string' && id !== '') held.set(id, String(op['logicalId']));
    }
  }
  return held;
}

/**
 * Before a journal write that drops a Retain key op, records the key in this stack's
 * `retained.json`; throws when it cannot, so the journal keeps its record.
 */
async function keepLeavingKeys(
  backend: S3StateBackend,
  stackName: string,
  region: string,
  held: ReadonlyMap<string, string>,
  after: RollbackJournal | null
): Promise<void> {
  if (held.size === 0) return;
  const now = journalRetainedKeys(after);
  const leaving = [...held].filter(([id]) => !now.has(id));
  if (leaving.length === 0) return;
  // Loaded here: the deployment layer imports this backend.
  const [{ keptAccessKeyWriter }, { noteKeptAccessKeys }] = await Promise.all([
    import('../../deployment/retained-readoption.js'),
    import('../../deployment/stack-access-keys.js'),
  ]);
  noteKeptAccessKeys(leaving.map(([id]) => id));
  const write = keptAccessKeyWriter(backend, stackName, region);
  for (const [physicalId, logicalId] of leaving) {
    await write({ logicalId, resourceType: ACCESS_KEY, physicalId });
  }
}

export async function loadRollbackJournal(
  this: S3StateBackend,
  stackName: string,
  region: string
): Promise<RollbackJournal | null> {
  const key = this.rollbackJournalKey(stackName, region);
  const touches = this.journalTouches.get(key) ?? 0;
  this.journalsReadAbsent.delete(key);
  const body = await this.getRawObject(key);
  if (body === null) {
    if ((this.journalTouches.get(key) ?? 0) === touches) this.journalsReadAbsent.add(key);
    return null;
  }
  const journal = parseRollbackJournal(body, stackName);
  if (mayCarryCreateOnlyCredentialText(body)) noteCreateOnlyCredentials(journal);
  for (const segment of journal.segments) {
    for (const op of [...segment.operations, ...(segment.failedOperations ?? [])]) {
      if (op.previousState) op.previousState = withSnapshotUnderDeclaredKeys(op.previousState);
    }
  }
  return journal;
}

/** No optimistic locking needed: every writer holds the stack lock. */
export async function appendRollbackJournalSegment(
  this: S3StateBackend,
  stackName: string,
  region: string,
  segment: RollbackJournalSegment
): Promise<void> {
  const existing = await this.loadRollbackJournal(stackName, region);
  const journal: RollbackJournal = existing ?? {
    journalVersion: ROLLBACK_JOURNAL_VERSION,
    stackName,
    region,
    segments: [],
  };
  journal.segments.push(segment);
  await this.putRawObject(
    this.getRollbackJournalKey(stackName, region),
    JSON.stringify(journal, null, 2)
  );
}

/**
 * Must run before completed ops replay, else a re-run re-issues applied failed-op reverts, which
 * can fail.
 */
export async function setRollbackJournalFailedOperations(
  this: S3StateBackend,
  stackName: string,
  region: string,
  remaining: FailedOperation[],
  segmentMatch?: (segment: RollbackJournalSegment) => boolean
): Promise<void> {
  const journal = await this.loadRollbackJournal(stackName, region);
  const newest = journal?.segments[journal.segments.length - 1];
  if (segmentMatch !== undefined && (!newest || !segmentMatch(newest))) {
    throw new Error('the rollback journal no longer ends with the expected segment');
  }
  if (!journal || !newest || (segmentMatch === undefined && !newest.failedOperations)) return;
  const held = journalRetainedKeys(journal);
  if (remaining.length === 0) delete newest.failedOperations;
  else newest.failedOperations = remaining;
  await keepLeavingKeys(this, stackName, region, held, journal);
  await this.putRawObject(
    this.getRollbackJournalKey(stackName, region),
    JSON.stringify(journal, null, 2)
  );
}

export async function dropRollbackJournalFailedOperations(
  this: S3StateBackend,
  stackName: string,
  region: string,
  drop: (op: FailedOperation, segment: RollbackJournalSegment) => boolean
): Promise<number> {
  const journal = await this.loadRollbackJournal(stackName, region);
  if (!journal) return 0;
  const held = journalRetainedKeys(journal);
  let removed = 0;
  for (const segment of journal.segments) {
    if (!segment.failedOperations) continue;
    const kept = segment.failedOperations.filter((op) => !drop(op, segment));
    removed += segment.failedOperations.length - kept.length;
    if (kept.length === 0) delete segment.failedOperations;
    else segment.failedOperations = kept;
  }
  if (removed === 0) return 0;
  await keepLeavingKeys(this, stackName, region, held, journal);
  await this.putRawObject(
    this.getRollbackJournalKey(stackName, region),
    JSON.stringify(journal, null, 2)
  );
  return removed;
}

export async function rewriteRollbackJournalFailedOperations(
  this: S3StateBackend,
  stackName: string,
  region: string,
  rewrite: (op: FailedOperation, segment: RollbackJournalSegment) => FailedOperation | null
): Promise<number> {
  const journal = await this.loadRollbackJournal(stackName, region);
  if (!journal) return 0;
  const held = journalRetainedKeys(journal);
  let changed = 0;
  for (const segment of journal.segments) {
    if (!segment.failedOperations) continue;
    const next: FailedOperation[] = [];
    for (const op of segment.failedOperations) {
      const out = rewrite(op, segment);
      if (out !== op) changed++;
      if (out !== null) next.push(out);
    }
    if (next.length === 0) delete segment.failedOperations;
    else segment.failedOperations = next;
  }
  if (changed === 0) return 0;
  await keepLeavingKeys(this, stackName, region, held, journal);
  await this.putRawObject(
    this.getRollbackJournalKey(stackName, region),
    JSON.stringify(journal, null, 2)
  );
  return changed;
}

export async function reduceRollbackJournalToFailedOperations(
  this: S3StateBackend,
  stackName: string,
  region: string,
  keep: (op: FailedOperation, segment: RollbackJournalSegment) => boolean,
  supersededLogicalIds: readonly string[] = [],
  demote: (op: FailedOperation, segment: RollbackJournalSegment) => boolean = () => false
): Promise<number> {
  const journal = await this.loadRollbackJournal(stackName, region);
  if (!journal) return 0;
  const held = journalRetainedKeys(journal);
  const carried = new Set(supersededLogicalIds);
  const kept: RollbackJournalSegment[] = [];
  let count = 0;
  const keptBySegment = journal.segments.map((segment) =>
    (segment.failedOperations ?? [])
      .filter((op) => keep(op, segment))
      .map((op) =>
        op.physicalIdRecoveredFromError === true && demote(op, segment)
          ? { ...op, physicalIdRecoveredFromError: false }
          : op
      )
  );
  // Never carry a kept op's own id: demoteSupersededOrphans would demote that op on the next read.
  const keptIds = new Set(keptBySegment.flat().map((op) => op.logicalId));
  for (let s = journal.segments.length - 1; s >= 0; s--) {
    const segment = journal.segments[s]!;
    for (const op of segment.operations) carried.add(op.logicalId);
    for (const id of segment.supersededLogicalIds ?? []) carried.add(id);
    const failed = keptBySegment[s]!;
    if (failed.length === 0) continue;
    const reduced: RollbackJournalSegment = {
      ...segment,
      initialDeploy: false,
      operations: [],
      failedOperations: failed,
    };
    delete reduced.previousOutputs;
    delete reduced.previousCrossStackReads;
    addSupersededIds(
      reduced,
      [...carried].filter((id) => !keptIds.has(id) || segment.supersededLogicalIds?.includes(id))
    );
    kept.unshift(reduced);
    count += failed.length;
  }
  journal.segments = kept;
  await keepLeavingKeys(this, stackName, region, held, journal);
  if (kept.length === 0) {
    await this.deleteRollbackJournal(stackName, region, true);
    return 0;
  }
  await this.putRawObject(
    this.getRollbackJournalKey(stackName, region),
    JSON.stringify(journal, null, 2)
  );
  return count;
}

export async function popRollbackJournalSegment(
  this: S3StateBackend,
  stackName: string,
  region: string,
  /** Moved ids are carried onto the next older segment in the same PUT as the pop. */
  restoredMoves?: Record<string, Record<string, string>>
): Promise<number> {
  const journal = await this.loadRollbackJournal(stackName, region);
  if (!journal || journal.segments.length === 0) {
    await this.deleteRollbackJournal(stackName, region, journal !== null);
    return 0;
  }
  const held = journalRetainedKeys(journal);
  const popped = journal.segments.pop()!;
  carrySupersededIds(popped, journal.segments[journal.segments.length - 1]);
  const older = journal.segments[journal.segments.length - 1];
  if (older !== undefined) {
    const carried: Record<string, Record<string, string>> = Object.fromEntries([
      ...Object.entries(popped.restoredMoves ?? {}),
      ...Object.entries(restoredMoves ?? {}),
    ]);
    if (Object.keys(carried).length > 0) {
      const merged = new Map<string, Map<string, string>>();
      for (const source of [older.restoredMoves ?? {}, carried]) {
        for (const [logicalId, pairs] of Object.entries(source)) {
          const into = merged.get(logicalId) ?? new Map<string, string>();
          for (const [from, to] of Object.entries(pairs)) into.set(from, to);
          merged.set(logicalId, into);
        }
      }
      older.restoredMoves = Object.fromEntries(
        [...merged].map(([logicalId, pairs]) => [logicalId, Object.fromEntries(pairs)])
      );
    }
  }
  await keepLeavingKeys(this, stackName, region, held, journal);
  if (journal.segments.length === 0) {
    await this.deleteRollbackJournal(stackName, region, true);
    return 0;
  }
  await this.putRawObject(
    this.getRollbackJournalKey(stackName, region),
    JSON.stringify(journal, null, 2)
  );
  return journal.segments.length;
}

export async function markRollbackJournalSuperseded(
  this: S3StateBackend,
  stackName: string,
  region: string,
  logicalIds: readonly string[]
): Promise<void> {
  if (logicalIds.length === 0) return;
  const journal = await this.loadRollbackJournal(stackName, region);
  const newest = journal?.segments[journal.segments.length - 1];
  if (!journal || !newest) return;
  addSupersededIds(newest, logicalIds);
  await this.putRawObject(
    this.getRollbackJournalKey(stackName, region),
    JSON.stringify(journal, null, 2)
  );
}

/**
 * Must throw on read/write failure, so the caller refuses the import rather than leave the journal
 * free to delete the resource.
 */
export async function markRollbackJournalImported(
  this: S3StateBackend,
  stackName: string,
  region: string,
  marks: readonly ImportedResourceMark[]
): Promise<string[]> {
  if (marks.length === 0) return [];
  const journal = await this.loadRollbackJournal(stackName, region);
  if (!journal) return [];
  const marked = new Set<string>();
  for (const segment of journal.segments) {
    const named = new Set(
      [...segment.operations, ...(segment.failedOperations ?? [])].map((op) => op.logicalId)
    );
    const hits = marks.filter((m) => named.has(m.logicalId));
    if (hits.length === 0) continue;
    const kept = (segment.importedResources ?? []).filter(
      (k) => !hits.some((m) => m.logicalId === k.logicalId)
    );
    segment.importedResources = [...kept, ...hits.map((m) => ({ ...m }))];
    for (const m of hits) marked.add(m.logicalId);
  }
  if (marked.size === 0) return [];
  addSupersededIds(journal.segments[journal.segments.length - 1]!, [...marked]);
  await this.putRawObject(
    this.getRollbackJournalKey(stackName, region),
    JSON.stringify(journal, null, 2)
  );
  return [...marked];
}

export async function dropRollbackJournalSegments(
  this: S3StateBackend,
  stackName: string,
  region: string,
  drop: (segment: RollbackJournalSegment) => boolean
): Promise<number> {
  const journal = await this.loadRollbackJournal(stackName, region);
  if (!journal) return 0;
  const held = journalRetainedKeys(journal);
  const kept: RollbackJournalSegment[] = [];
  for (const segment of journal.segments) {
    if (!drop(segment)) kept.push(segment);
    else carrySupersededIds(segment, kept[kept.length - 1]);
  }
  const removed = journal.segments.length - kept.length;
  if (removed === 0) return 0;
  journal.segments = kept;
  await keepLeavingKeys(this, stackName, region, held, journal);
  if (kept.length === 0) {
    await this.deleteRollbackJournal(stackName, region, true);
    return removed;
  }
  await this.putRawObject(
    this.getRollbackJournalKey(stackName, region),
    JSON.stringify(journal, null, 2)
  );
  return removed;
}

/**
 * Versioned bucket: old journal versions can hold passwords, so purge them even if the delete
 * failed.
 */
export async function deleteRollbackJournal(
  this: S3StateBackend,
  stackName: string,
  region: string,
  /** The caller already kept the journal's Retain keys. */
  keysKept = false
): Promise<boolean> {
  if (!keysKept && !this.rollbackJournalReadAbsent(stackName, region)) {
    const body = await this.getRawObject(this.rollbackJournalKey(stackName, region));
    let journal: unknown = null;
    try {
      journal = body === null ? null : JSON.parse(body);
    } catch {
      // Not JSON: it records nothing a reader could find.
    }
    await keepLeavingKeys(this, stackName, region, journalRetainedKeys(journal), null);
  }
  await this.ensureClientForBucket();
  const key = this.getRollbackJournalKey(stackName, region);
  let gone = true;
  try {
    await this.s3Client.send(
      new DeleteObjectCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Key: key,
      })
    );
  } catch (error) {
    // No early return: noncurrent versions can survive even when the current object is not found.
    if (!isNoSuchKey(error) && (error as { name?: string }).name !== 'NotFound') {
      gone = false;
      this.logger.warn(
        `Failed to delete rollback journal for ${this.stackRef(stackName, region)}: ${errorDetail(error)}`
      );
    }
  }
  await this.purgeNoncurrentVersions([key], {
    objectDescription: ROLLBACK_JOURNAL_OBJECT_DESCRIPTION,
  });
  return gone;
}
