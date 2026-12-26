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
import {
  keepKeyEntries,
  keptKeysOfFiles,
  lostKeyEntries,
  lostKeysOfJournal,
  namesStartedRotation,
  type KeptKeyEntry,
} from './kept-keys.js';
import { heldRotationKey } from '../../deployment/credential-rotation-marks.js';
import { unionKeptCreates } from '../../deployment/rollback-executor/kept-creates-run.js';
import type { StackState } from '../../types/state.js';
import { journalKeyRows } from '../kept-access-keys.js';

/** The access keys a journal keeps (its `Retain` failed creates), by key id. */
export function journalRetainedKeys(journal: unknown): Map<string, KeptKeyEntry> {
  return new Map(
    journalKeyRows(journal).map((row) => [
      row.keyId,
      { logicalId: row.logicalId, physicalId: row.keyId },
    ])
  );
}

/** The keys a journal records before a write: its Retain creates, and its started rotations. */
interface KeysBefore {
  retained: ReadonlyMap<string, KeptKeyEntry>;
  rotations?: Pick<RollbackJournal, 'segments'>;
}

function keysBefore(journal: RollbackJournal | null): KeysBefore {
  return {
    retained: journalRetainedKeys(journal),
    ...(journal !== null &&
      namesStartedRotation(journal) && {
        rotations: { segments: journal.segments.map((segment) => ({ ...segment })) },
      }),
  };
}

/**
 * Before a journal write that drops a key it keeps, or the only record of a rotated one, records
 * the key in this stack's `retained.json`; throws when it cannot, so the journal keeps its record.
 */
async function keepLeavingKeys(
  backend: S3StateBackend,
  stackName: string,
  region: string,
  { retained, rotations }: KeysBefore,
  after: RollbackJournal,
  outputsPublished?: boolean
): Promise<void> {
  const now = journalRetainedKeys(after);
  const leaving = [...retained.values()].filter((e) => !now.has(e.physicalId));
  if (rotations !== undefined) {
    const rotationIds = (journal: Pick<RollbackJournal, 'segments'>): Set<string | undefined> =>
      new Set(journal.segments.flatMap((segment) => segment.operations.map(heldRotationKey)));
    const left = rotationIds(after);
    if ([...rotationIds(rotations)].some((id) => id !== undefined && !left.has(id))) {
      const lost = await lostKeysOfJournal(
        backend,
        stackName,
        region,
        rotations,
        undefined,
        outputsPublished
      );
      leaving.push(...lost.filter((e) => !left.has(e.physicalId)));
    }
  }
  await keepKeyEntries(backend, stackName, region, leaving);
}

export async function loadRollbackJournal(
  this: S3StateBackend,
  stackName: string,
  region: string
): Promise<RollbackJournal | null> {
  const key = this.rollbackJournalKey(stackName, region);
  const touches = this.journalTouches.get(key) ?? 0;
  this.journalsReadAbsent.delete(key);
  const body = await this.readStackFile(key);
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
  segment: RollbackJournalSegment,
  settled?: (op: FailedOperation, segment: RollbackJournalSegment) => boolean
): Promise<void> {
  const existing = await this.loadRollbackJournal(stackName, region);
  const held = keysBefore(existing);
  if (existing && settled) dropFailedOperations(existing, settled);
  const journal: RollbackJournal = existing ?? {
    journalVersion: ROLLBACK_JOURNAL_VERSION,
    stackName,
    region,
    segments: [],
  };
  journal.segments.push(segment);
  await keepLeavingKeys(this, stackName, region, held, journal);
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
  segmentMatch?: (segment: RollbackJournalSegment) => boolean,
  regeneratedSecrets: Iterable<string> = []
): Promise<void> {
  const journal = await this.loadRollbackJournal(stackName, region);
  const newest = journal?.segments[journal.segments.length - 1];
  if (segmentMatch !== undefined && (!newest || !segmentMatch(newest))) {
    throw new Error('the rollback journal no longer ends with the expected segment');
  }
  if (!journal || !newest || (segmentMatch === undefined && !newest.failedOperations)) return;
  const held = keysBefore(journal);
  if (remaining.length === 0) delete newest.failedOperations;
  else newest.failedOperations = remaining;
  // A re-run no longer sees the failed secret update that was stripped.
  const regenerated = new Set([...(newest.regeneratedSecrets ?? []), ...regeneratedSecrets]);
  if (regenerated.size > 0) newest.regeneratedSecrets = [...regenerated];
  await keepLeavingKeys(this, stackName, region, held, journal);
  await this.putRawObject(
    this.getRollbackJournalKey(stackName, region),
    JSON.stringify(journal, null, 2)
  );
}

function dropFailedOperations(
  journal: RollbackJournal,
  drop: (op: FailedOperation, segment: RollbackJournalSegment) => boolean
): number {
  let removed = 0;
  for (const segment of journal.segments) {
    if (!segment.failedOperations) continue;
    const kept = segment.failedOperations.filter((op) => !drop(op, segment));
    removed += segment.failedOperations.length - kept.length;
    if (kept.length === 0) delete segment.failedOperations;
    else segment.failedOperations = kept;
  }
  return removed;
}

export async function dropRollbackJournalFailedOperations(
  this: S3StateBackend,
  stackName: string,
  region: string,
  drop: (op: FailedOperation, segment: RollbackJournalSegment) => boolean,
  regeneratedSecrets: Iterable<string> = []
): Promise<number> {
  const journal = await this.loadRollbackJournal(stackName, region);
  if (!journal) return 0;
  const held = keysBefore(journal);
  const before = journal.segments.map((segment) => segment.failedOperations?.length);
  const removed = dropFailedOperations(journal, drop);
  if (removed === 0) return 0;
  const regenerated = [...regeneratedSecrets];
  journal.segments.forEach((segment, i) => {
    if (regenerated.length === 0 || segment.failedOperations?.length === before[i]) return;
    segment.regeneratedSecrets = [
      ...new Set([...(segment.regeneratedSecrets ?? []), ...regenerated]),
    ];
  });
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
  const held = keysBefore(journal);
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
  const held = keysBefore(journal);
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
    await this.deleteRollbackJournal(stackName, region, { keysKept: true });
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
  restoredMoves?: Record<string, Record<string, string>>,
  /** Carried with them. */
  regeneratedSecrets: Iterable<string> = [],
  /** Per stack record name; replaces the popped segment's own when given. */
  keptCreates?: Readonly<Record<string, Iterable<string>>>
): Promise<number> {
  const journal = await this.loadRollbackJournal(stackName, region);
  if (!journal || journal.segments.length === 0) {
    await this.deleteRollbackJournal(stackName, region, { keysKept: journal !== null });
    return 0;
  }
  const held = keysBefore(journal);
  const popped = journal.segments.pop()!;
  carrySupersededIds(popped, journal.segments[journal.segments.length - 1]);
  const older = journal.segments[journal.segments.length - 1];
  if (older !== undefined) {
    const regenerated = new Set([
      ...(older.regeneratedSecrets ?? []),
      ...(popped.regeneratedSecrets ?? []),
      ...regeneratedSecrets,
    ]);
    if (regenerated.size > 0) older.regeneratedSecrets = [...regenerated];
    // The caller's run set started from the popped segment's and dropped what it replayed again.
    carryKeptCreates(older, keptCreates ?? popped.keptCreates);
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
  // Only the stack's own rollback pops, and it deletes a key only published Outputs read.
  await keepLeavingKeys(this, stackName, region, held, journal, false);
  if (journal.segments.length === 0) {
    await this.deleteRollbackJournal(stackName, region, { keysKept: true });
    return 0;
  }
  await this.putRawObject(
    this.getRollbackJournalKey(stackName, region),
    JSON.stringify(journal, null, 2)
  );
  return journal.segments.length;
}

function carryKeptCreates(
  older: RollbackJournalSegment,
  source: Readonly<Record<string, Iterable<string>>> | undefined
): void {
  const merged = unionKeptCreates(older.keptCreates, source);
  if (merged !== undefined) older.keptCreates = merged;
}

/** On the newest segment of `runId`: a re-run that skips a reverted nested row still reads them. */
export async function addRollbackJournalKeptCreates(
  this: S3StateBackend,
  stackName: string,
  region: string,
  runId: string,
  keptCreates: Readonly<Record<string, Iterable<string>>>
): Promise<void> {
  if (unionKeptCreates(keptCreates) === undefined) return;
  const journal = await this.loadRollbackJournal(stackName, region);
  const segment = journal?.segments.findLast((s) => s.runId === runId);
  if (!journal || !segment) return;
  const before = JSON.stringify(segment.keptCreates ?? {});
  carryKeptCreates(segment, keptCreates);
  if (JSON.stringify(segment.keptCreates ?? {}) === before) return;
  await this.putRawObject(
    this.getRollbackJournalKey(stackName, region),
    JSON.stringify(journal, null, 2)
  );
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
  marks: readonly ImportedResourceMark[],
  /** The state the import replaces: it alone shows which rotated keys only the journal names. */
  replaced?: StackState
): Promise<string[]> {
  if (marks.length === 0 && replaced === undefined) return [];
  const journal = await this.loadRollbackJournal(stackName, region);
  if (!journal) return [];
  if (replaced !== undefined) {
    await keepKeyEntries(this, stackName, region, await lostKeyEntries(journal, replaced));
  }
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
  const held = keysBefore(journal);
  const kept: RollbackJournalSegment[] = [];
  for (const segment of journal.segments) {
    if (!drop(segment)) kept.push(segment);
    else {
      carrySupersededIds(segment, kept[kept.length - 1]);
      const older = kept[kept.length - 1];
      if (older !== undefined) carryKeptCreates(older, segment.keptCreates);
    }
  }
  const removed = journal.segments.length - kept.length;
  if (removed === 0) return 0;
  journal.segments = kept;
  await keepLeavingKeys(this, stackName, region, held, journal);
  if (kept.length === 0) {
    await this.deleteRollbackJournal(stackName, region, { keysKept: true });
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
  /** `keysKept`: the caller already kept the journal's Retain keys. */
  options: { keysKept?: boolean } = {}
): Promise<boolean> {
  if (options.keysKept !== true) {
    const key = this.rollbackJournalKey(stackName, region);
    await keepKeyEntries(
      this,
      stackName,
      region,
      await keptKeysOfFiles(this, stackName, region, [{ key, kind: 'journal' }])
    );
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
      this.noteBody(key, undefined);
      this.logger.warn(
        `Failed to delete rollback journal for ${this.stackRef(stackName, region)}: ${errorDetail(error)}`
      );
    }
  }
  if (gone) this.noteBody(key, null);
  await this.purgeNoncurrentVersions([key], {
    objectDescription: ROLLBACK_JOURNAL_OBJECT_DESCRIPTION,
  });
  return gone;
}
