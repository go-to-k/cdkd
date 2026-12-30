import type { ResourceState } from '../../types/state.js';
import { dropVoidProofs } from '../newer-ids.js';
import type { RestoredRecords, RunEvidence } from '../../types/rollback-journal.js';
import { withSnapshotUnderDeclaredKeys } from '../../provisioning/readback-key-aliases.js';
import type { S3StateBackend } from '../s3-state-backend.js';
import {
  mayCarryCreateOnlyCredentialText,
  noteCreateOnlyCredentials,
} from '../../deployment/secret-redaction/create-only-credential-copies.js';
import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import {
  ROLLBACK_JOURNAL_VERSION,
  TOMBSTONED_JOURNAL_VERSION,
  parseRollbackJournal,
  mergedLeftLiveReads,
  safeMoveKey,
  type HeldCopies,
  type JournalEvidence,
  type ImportedResourceMark,
  type RestoredMoves,
  type RollbackJournal,
  type RollbackJournalSegment,
} from '../../types/rollback-journal.js';
import type { CompletedOperation, FailedOperation } from '../../deployment/rollback-executor.js';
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
import type { StackState } from '../../types/state.js';
import { journalKeyRows } from '../kept-access-keys.js';
import {
  addTombstones,
  applyTombstones,
  evidenceBefore,
  sharedIds,
  unexplainedNames,
  voidReusedEvidence,
  voidsOnRemoval,
  withoutReusedCopies,
} from '../reused-copy-ids.js';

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
  /** Every write passes through `keepLeavingKeys`, so it also voids evidence an op's removal makes stale. */
  evidence: ReturnType<typeof evidenceBefore>;
}

function keysBefore(journal: RollbackJournal | null): KeysBefore {
  return {
    retained: journalRetainedKeys(journal),
    evidence: evidenceBefore(journal?.segments ?? []),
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
  { retained, rotations, evidence }: KeysBefore,
  after: RollbackJournal,
  outputsPublished?: boolean
): Promise<void> {
  addTombstones((after.voidedCopies ??= {}), voidReusedEvidence(evidence, after.segments));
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

/** The copy ids the journal voids for every logical id, as `addRollbackJournalEvidence` returns. */
function voidedForAll(journal: RollbackJournal): string[] {
  return Object.entries(journal.voidedCopies ?? {}).flatMap(([id, owner]) =>
    owner === '' ? [id] : []
  );
}

function noteVoidedIds(journal: RollbackJournal, run: RunEvidence | undefined): void {
  if (run?.noteVoided === undefined) return;
  for (const id of voidedForAll(journal)) run.noteVoided(id);
}

/**
 * Every PUT of the journal key goes through here (#9741): it keeps the tombstones, strips every
 * link they void, and writes version 2 while any exist, so a cdkd that cannot read them refuses.
 */
async function putJournal(
  backend: S3StateBackend,
  stackName: string,
  region: string,
  journal: RollbackJournal
): Promise<void> {
  applyTombstones(journal.segments, journal.voidedCopies);
  const voided = Object.keys(journal.voidedCopies ?? {}).length > 0;
  if (!voided) delete journal.voidedCopies;
  journal.journalVersion = voided ? TOMBSTONED_JOURNAL_VERSION : 1;
  await backend.putRawObject(
    backend.getRollbackJournalKey(stackName, region),
    JSON.stringify(journal, null, 2)
  );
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
  // A copy id two sources link to anywhere vouches through neither, whatever a replay reads first.
  addTombstones(
    (journal.voidedCopies ??= {}),
    unexplainedNames(sharedIds(journal.segments.map((segment) => segment.recreatedCopies)))
  );
  applyTombstones(journal.segments, journal.voidedCopies);
  if (Object.keys(journal.voidedCopies).length === 0) delete journal.voidedCopies;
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
  settled?: (op: FailedOperation, segment: RollbackJournalSegment) => boolean,
  /** The stack's records as state saves them. */
  saved?: () => Readonly<Record<string, ResourceState>>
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
  dropVoidProofs(journal.segments, segment, saved);
  journal.segments.push(segment);
  await keepLeavingKeys(this, stackName, region, held, journal);
  await putJournal(this, stackName, region, journal);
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
  await putJournal(this, stackName, region, journal);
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
  await putJournal(this, stackName, region, journal);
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
  await putJournal(this, stackName, region, journal);
  return changed;
}

/** Rewrites completed operations in place; the callback returns `op` itself for no change. */
export async function rewriteRollbackJournalOperations(
  this: S3StateBackend,
  stackName: string,
  region: string,
  rewrite: (op: CompletedOperation, segment: RollbackJournalSegment) => CompletedOperation
): Promise<number> {
  const journal = await this.loadRollbackJournal(stackName, region);
  if (!journal) return 0;
  const held = keysBefore(journal);
  let changed = 0;
  for (const segment of journal.segments) {
    segment.operations = segment.operations.map((op) => {
      const out = rewrite(op, segment);
      if (out !== op) changed++;
      return out;
    });
  }
  if (changed === 0) return 0;
  await keepLeavingKeys(this, stackName, region, held, journal);
  await putJournal(this, stackName, region, journal);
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
    delete reduced.restoredRecords;
    delete reduced.ownRestoredRecords;
    delete reduced.previousOutputs;
    delete reduced.previousCrossStackReads;
    delete reduced.previousNestedStackTags;
    delete reduced.previousConditionVerdicts;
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
  await putJournal(this, stackName, region, journal);
  return count;
}

/** Drops a link the parser refuses (an unsafe key or an empty target). */
function mergedMoves(...sources: (RestoredMoves | undefined)[]): RestoredMoves {
  const merged = new Map<string, Map<string, string>>();
  for (const source of sources) {
    for (const [logicalId, pairs] of Object.entries(source ?? {})) {
      if (!safeMoveKey(logicalId)) continue;
      const into = merged.get(logicalId) ?? new Map<string, string>();
      for (const [from, to] of Object.entries(pairs)) {
        if (safeMoveKey(from) && typeof to === 'string' && to !== '') into.set(from, to);
      }
      if (into.size > 0) merged.set(logicalId, into);
    }
  }
  return Object.fromEntries(
    [...merged].map(([logicalId, pairs]) => [logicalId, Object.fromEntries(pairs)])
  );
}

function mergedHeld(...sources: (HeldCopies | undefined)[]): HeldCopies {
  const merged = new Map<string, Set<string>>();
  for (const source of sources) {
    for (const [logicalId, ids] of Object.entries(source ?? {})) {
      if (!safeMoveKey(logicalId)) continue;
      const into = merged.get(logicalId) ?? new Set<string>();
      for (const id of ids) if (typeof id === 'string' && id !== '') into.add(id);
      if (into.size > 0) merged.set(logicalId, into);
    }
  }
  return Object.fromEntries([...merged].map(([logicalId, ids]) => [logicalId, [...ids]]));
}

function setEvidence(
  segment: RollbackJournalSegment,
  recreated: RestoredMoves,
  heldCopies: HeldCopies
): void {
  if (Object.keys(recreated).length > 0) segment.recreatedCopies = recreated;
  else delete segment.recreatedCopies;
  if (Object.keys(heldCopies).length > 0) segment.heldCopies = heldCopies;
  else delete segment.heldCopies;
}

/** Onto the next older segment, with what the caller adds there (`heldCopies`). */
export function carryEvidence(
  removed: RollbackJournalSegment,
  older: RollbackJournalSegment | undefined,
  heldCopies?: HeldCopies
): void {
  if (older === undefined) return;
  setEvidence(
    older,
    mergedMoves(older.recreatedCopies, removed.recreatedCopies),
    mergedHeld(older.heldCopies, removed.heldCopies, removed.leftCopies, heldCopies)
  );
  setLeftLiveReads(older, older.leftLiveReads, removed.leftLiveReads);
}

function setLeftLiveReads(
  segment: RollbackJournalSegment,
  ...sources: Parameters<typeof mergedLeftLiveReads>
): void {
  const reads = mergedLeftLiveReads(...sources);
  if (reads.length > 0) segment.leftLiveReads = reads;
  else delete segment.leftLiveReads;
}

/**
 * Save a rollback run's evidence on a segment (by `timestamp`, else the newest): its re-creates
 * before the state save recording a copy, or the copies a newer segment left (`heldCopies`).
 */
export async function addRollbackJournalEvidence(
  this: S3StateBackend,
  stackName: string,
  region: string,
  evidence: JournalEvidence,
  /** The segment by timestamp, and by run where it has one: another run may share a timestamp. */
  at?: { timestamp: number; runId?: string }
): Promise<string[]> {
  const journal = await this.loadRollbackJournal(stackName, region);
  const segment =
    at === undefined
      ? journal?.segments.at(-1)
      : journal?.segments.findLast((s) => s.timestamp === at.timestamp && s.runId === at.runId);
  if (!journal || !segment) throw new Error('the rollback journal no longer holds the segment');
  const held = keysBefore(journal);
  setEvidence(
    segment,
    mergedMoves(segment.recreatedCopies, evidence.recreatedCopies),
    mergedHeld(segment.heldCopies, evidence.heldCopies)
  );
  if (evidence.leftCopies !== undefined) {
    segment.leftCopies = mergedHeld(evidence.leftCopies);
    delete segment.ownRestoredRecords;
    if (evidence.restored !== undefined) segment.ownRestoredRecords = { ...evidence.restored };
  }
  setLeftLiveReads(segment, segment.leftLiveReads, evidence.leftLiveReads);
  await keepLeavingKeys(this, stackName, region, held, journal);
  await putJournal(this, stackName, region, journal);
  // The ids no link vouches for any more: the caller's run must not carry its own link back.
  return voidedForAll(journal);
}

export async function popRollbackJournalSegment(
  this: S3StateBackend,
  stackName: string,
  region: string,
  /** Moved ids are carried onto the next older segment in the same PUT as the pop. */
  restoredMoves?: Record<string, Record<string, string>>,
  /** Carried with them. */
  regeneratedSecrets: Iterable<string> = [],
  /** The copies the popped segment's ops left in the record, marked on the older segment. */
  heldCopies?: HeldCopies,
  /** The ids of the popped segment's ops whose record its rollback put back. */
  restored: RestoredRecords = {},
  /** Carried in the pop's own write: no older link to an unexplained id vouches. */
  run: RunEvidence = {}
): Promise<number> {
  const journal = await this.loadRollbackJournal(stackName, region);
  if (!journal || journal.segments.length === 0) {
    await this.deleteRollbackJournal(stackName, region, { keysKept: journal !== null });
    return 0;
  }
  const held = keysBefore(journal);
  voidsOnRemoval(held.evidence, [journal.segments.length - 1], run.unexplained ?? []);
  const popped = journal.segments.pop()!;
  const runLinks = withoutReusedCopies(
    run.recreated === undefined
      ? popped.recreatedCopies
      : mergedMoves(popped.recreatedCopies, run.recreated),
    unexplainedNames(run.unexplained)
  );
  if (runLinks === undefined) delete popped.recreatedCopies;
  else popped.recreatedCopies = runLinks;
  carrySupersededIds(popped, journal.segments[journal.segments.length - 1], restored);
  const older = journal.segments[journal.segments.length - 1];
  if (older !== undefined) {
    const regenerated = new Set([
      ...(older.regeneratedSecrets ?? []),
      ...(popped.regeneratedSecrets ?? []),
      ...regeneratedSecrets,
    ]);
    if (regenerated.size > 0) older.regeneratedSecrets = [...regenerated];
    const carried: Record<string, Record<string, string>> = Object.fromEntries([
      ...Object.entries(popped.restoredMoves ?? {}),
      ...Object.entries(restoredMoves ?? {}),
    ]);
    if (Object.keys(carried).length > 0) {
      older.restoredMoves = mergedMoves(older.restoredMoves, carried);
    }
    carryEvidence(popped, older, heldCopies);
  }
  // Only the stack's own rollback pops, and it deletes a key only published Outputs read.
  await keepLeavingKeys(this, stackName, region, held, journal, false);
  if (journal.segments.length === 0) {
    await this.deleteRollbackJournal(stackName, region, { keysKept: true });
    return 0;
  }
  await putJournal(this, stackName, region, journal);
  noteVoidedIds(journal, run);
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
  await putJournal(this, stackName, region, journal);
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
  await putJournal(this, stackName, region, journal);
  return [...marked];
}

export async function dropRollbackJournalSegments(
  this: S3StateBackend,
  stackName: string,
  region: string,
  drop: (segment: RollbackJournalSegment) => boolean,
  /** As the pop's, carried in the drop's own write. */
  run: RunEvidence = {}
): Promise<number> {
  const journal = await this.loadRollbackJournal(stackName, region);
  if (!journal) return 0;
  const held = keysBefore(journal);
  const dropped = journal.segments.flatMap((segment, i) => (drop(segment) ? [i] : []));
  voidsOnRemoval(held.evidence, dropped, run.unexplained ?? []);
  const newest = journal.segments[dropped.at(-1) ?? -1];
  if (newest !== undefined && run.recreated !== undefined) {
    newest.recreatedCopies = mergedMoves(newest.recreatedCopies, run.recreated);
  }
  const kept: RollbackJournalSegment[] = [];
  const voided = unexplainedNames(run.unexplained);
  for (const segment of journal.segments) {
    if (!drop(segment)) kept.push(segment);
    else {
      const links = withoutReusedCopies(segment.recreatedCopies, voided);
      if (links === undefined) delete segment.recreatedCopies;
      else segment.recreatedCopies = links;
      carrySupersededIds(segment, kept[kept.length - 1]);
      carryEvidence(segment, kept[kept.length - 1]);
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
  await putJournal(this, stackName, region, journal);
  noteVoidedIds(journal, run);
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
