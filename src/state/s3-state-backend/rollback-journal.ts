import type { ResourceState } from '../../types/state.js';
import { dropVoidProofs } from '../newer-ids.js';
import type { LeftLiveReaderCopy, RestoredRecords } from '../../types/rollback-journal.js';
import { withSnapshotUnderDeclaredKeys } from '../../provisioning/readback-key-aliases.js';
import type { S3StateBackend } from '../s3-state-backend.js';
import {
  mayCarryCreateOnlyCredentialText,
  noteCreateOnlyCredentials,
} from '../../deployment/secret-redaction/create-only-credential-copies.js';
import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { leftAttemptsOf } from '../../deployment/rollback-executor/left-attempts.js';
import {
  mergeLeftAttempts,
  setLeftAttempts,
  type LeftAttempt,
} from '../../types/rollback-journal-left-attempts.js';
import {
  ROLLBACK_JOURNAL_BASE_VERSION,
  LEFT_LIVE_COPIES_JOURNAL_VERSION,
  mergedLeftLiveCopies,
  parseRollbackJournal,
  mergedLeftLiveReads,
  safeMoveKey,
  type HeldCopies,
  type JournalEvidence,
  type ImportedResourceMark,
  type RecreatedLink,
  type RecreatedLinks,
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

/** Every journal PUT, so each writer sends the same bytes for the same journal. */
async function putJournal(
  backend: S3StateBackend,
  stackName: string,
  region: string,
  journal: RollbackJournal
): Promise<void> {
  await backend.putRawObject(
    backend.getRollbackJournalKey(stackName, region),
    JSON.stringify(journal, null, 2)
  );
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

export type AppendSegmentRest =
  Parameters<typeof appendRollbackJournalSegment> extends [string, string, unknown, ...infer Rest]
    ? Rest
    : never;

/** No optimistic locking needed: every writer holds the stack lock. */
export async function appendRollbackJournalSegment(
  this: S3StateBackend,
  stackName: string,
  region: string,
  segment: RollbackJournalSegment,
  settled?: (op: FailedOperation, segment: RollbackJournalSegment) => boolean,
  /** The stack's records as state saves them. */
  saved?: () => Readonly<Record<string, ResourceState>>,
  /** Earlier segments of the same run that `segment` covers. */
  replaces?: (segment: RollbackJournalSegment) => boolean
): Promise<void> {
  const existing = await this.loadRollbackJournal(stackName, region);
  const held = keysBefore(existing);
  if (existing && settled) dropFailedOperations(existing, settled);
  const journal: RollbackJournal = existing ?? {
    journalVersion: ROLLBACK_JOURNAL_BASE_VERSION,
    stackName,
    region,
    segments: [],
  };
  if (replaces) journal.segments = journal.segments.filter((s) => !replaces(s));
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
  demote: (op: FailedOperation, segment: RollbackJournalSegment) => boolean = () => false,
  /** The logical ids the deploy wrote: no attempt is left under them. */
  written: readonly string[] = supersededLogicalIds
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
  // A dropped failed op is left as AWS holds it: the older kept segments hold off its copy.
  let leftNewer: LeftAttempt[] = [];
  for (let s = journal.segments.length - 1; s >= 0; s--) {
    const segment = journal.segments[s]!;
    for (const op of segment.operations) carried.add(op.logicalId);
    for (const id of segment.supersededLogicalIds ?? []) carried.add(id);
    const failed = keptBySegment[s]!;
    const leftHere = leftNewer;
    leftNewer = mergeLeftAttempts(
      leftNewer,
      segment.leftAttempts,
      leftAttemptsOf(
        (segment.failedOperations ?? []).filter((op) => !keep(op, segment)),
        segment.failedOperations
      )
    );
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
    setLeftAttempts(reduced, mergeLeftAttempts(segment.leftAttempts, leftHere));
    kept.unshift(reduced);
    count += failed.length;
  }
  journal.segments = kept;
  dropLeftAttemptsOn(journal, written);
  settleCopiesVersion(journal);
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

function sameLink(a: RecreatedLink, b: RecreatedLink): boolean {
  return (
    a.from === b.from &&
    a.to === b.to &&
    a.identity === b.identity &&
    a.replacedIdentity === b.replacedIdentity
  );
}

function mergedLinks(...sources: (RecreatedLinks | undefined)[]): RecreatedLinks {
  const merged = new Map<string, RecreatedLink[]>();
  for (const source of sources) {
    for (const [logicalId, links] of Object.entries(source ?? {})) {
      if (!safeMoveKey(logicalId) || !Array.isArray(links)) continue;
      const into = merged.get(logicalId) ?? [];
      for (const link of links) {
        if (into.some((kept) => sameLink(kept, link))) continue;
        into.push({
          from: link.from,
          to: link.to,
          ...(link.identity !== undefined && { identity: link.identity }),
          ...(link.replacedIdentity !== undefined && { replacedIdentity: link.replacedIdentity }),
        });
      }
      if (into.length > 0) merged.set(logicalId, into);
    }
  }
  return Object.fromEntries(merged);
}

function setEvidence(
  segment: RollbackJournalSegment,
  recreated: RestoredMoves,
  heldCopies: HeldCopies,
  links: RecreatedLinks
): void {
  if (Object.keys(recreated).length > 0) segment.recreatedCopies = recreated;
  else delete segment.recreatedCopies;
  if (Object.keys(links).length > 0) segment.recreatedLinks = links;
  else delete segment.recreatedLinks;
  if (Object.keys(heldCopies).length > 0) segment.heldCopies = heldCopies;
  else delete segment.heldCopies;
}

/** Onto the next older segment, with what the caller adds there (`heldCopies`). */
export function carryEvidence(
  removed: RollbackJournalSegment,
  older: RollbackJournalSegment | undefined,
  heldCopies?: HeldCopies,
  journal?: RollbackJournal
): void {
  if (older === undefined) return;
  setEvidence(
    older,
    mergedMoves(older.recreatedCopies, removed.recreatedCopies),
    mergedHeld(older.heldCopies, removed.heldCopies, removed.leftCopies, heldCopies),
    mergedLinks(older.recreatedLinks, removed.recreatedLinks)
  );
  setLeftLiveReads(older, older.leftLiveReads, removed.leftLiveReads);
  setLeftLiveCopies(older, removed.leftLiveCopies, journal);
}

/** Adds `copies` to the segment's own, at the version a cdkd that would drop them refuses. */
function setLeftLiveCopies(
  segment: RollbackJournalSegment,
  copies: readonly LeftLiveReaderCopy[] | undefined,
  journal?: RollbackJournal
): void {
  if (copies === undefined || copies.length === 0) return;
  segment.leftLiveCopies = mergedLeftLiveCopies(segment.leftLiveCopies, copies);
  if (journal !== undefined) {
    journal.journalVersion = Math.max(journal.journalVersion, LEFT_LIVE_COPIES_JOURNAL_VERSION);
  }
}

/** Back to the base version once no segment holds a copy: an older cdkd reads the journal again. */
function settleCopiesVersion(journal: RollbackJournal): void {
  if (
    journal.journalVersion === LEFT_LIVE_COPIES_JOURNAL_VERSION &&
    !journal.segments.some((segment) => (segment.leftLiveCopies ?? []).length > 0)
  ) {
    journal.journalVersion = ROLLBACK_JOURNAL_BASE_VERSION;
  }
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
): Promise<boolean | void> {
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
    mergedHeld(segment.heldCopies, evidence.heldCopies),
    mergedLinks(segment.recreatedLinks, evidence.recreatedLinks)
  );
  if (evidence.leftCopies !== undefined) {
    segment.leftCopies = mergedHeld(evidence.leftCopies);
    delete segment.ownRestoredRecords;
    if (evidence.restored !== undefined) segment.ownRestoredRecords = { ...evidence.restored };
  }
  setLeftLiveReads(segment, segment.leftLiveReads, evidence.leftLiveReads);
  if (evidence.leftAttempts !== undefined) setLeftAttempts(segment, evidence.leftAttempts);
  // Onto the segment below: this one's own replay is never refused by what it left. None for the
  // oldest, whose removal removes the journal.
  const below = journal.segments[journal.segments.indexOf(segment) - 1];
  if (below !== undefined) setLeftLiveCopies(below, evidence.leftLiveCopies, journal);
  await keepLeavingKeys(this, stackName, region, held, journal);
  await putJournal(this, stackName, region, journal);
  // Whether the copies, if any, have a segment to hold them on.
  return below !== undefined || (evidence.leftLiveCopies ?? []).length === 0;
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
  /** The copies its rollback left that no record names: they go onto the older segment. */
  leftLiveCopies: readonly LeftLiveReaderCopy[] = []
): Promise<number> {
  const journal = await this.loadRollbackJournal(stackName, region);
  if (!journal || journal.segments.length === 0) {
    await this.deleteRollbackJournal(stackName, region, { keysKept: journal !== null });
    return 0;
  }
  const held = keysBefore(journal);
  const popped = journal.segments.pop()!;
  // The failed ops still journaled are those the rollback left as AWS holds them.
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
    carryEvidence(popped, older, heldCopies, journal);
    // A segment appended after this pop sits above them: it is never held.
    setLeftLiveCopies(older, leftLiveCopies, journal);
  }
  settleCopiesVersion(journal);
  // Only the stack's own rollback pops, and it deletes a key only published Outputs read.
  await keepLeavingKeys(this, stackName, region, held, journal, false);
  if (journal.segments.length === 0) {
    await this.deleteRollbackJournal(stackName, region, { keysKept: true });
    return 0;
  }
  await putJournal(this, stackName, region, journal);
  return journal.segments.length;
}

/** A deploy that wrote these ids made their records current: no attempt is left under them. */
function dropLeftAttemptsOn(journal: RollbackJournal, logicalIds: readonly string[]): void {
  const written = new Set(logicalIds);
  for (const segment of journal.segments) {
    const left = segment.leftAttempts?.filter((entry) => !written.has(entry.logicalId));
    if (left !== undefined) setLeftAttempts(segment, left);
  }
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
  dropLeftAttemptsOn(journal, logicalIds);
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
      carryEvidence(segment, kept[kept.length - 1], undefined, journal);
    }
  }
  const removed = journal.segments.length - kept.length;
  if (removed === 0) return 0;
  journal.segments = kept;
  settleCopiesVersion(journal);
  await keepLeavingKeys(this, stackName, region, held, journal);
  if (kept.length === 0) {
    const gone = await this.deleteRollbackJournal(stackName, region, { keysKept: true });
    return gone ? removed : 0;
  }
  await putJournal(this, stackName, region, journal);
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
