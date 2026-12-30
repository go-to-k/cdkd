/** No ETag locking on the journal: every writer must hold the stack lock. */

import type { CompletedOperation, FailedOperation } from '../deployment/rollback-executor.js';
import {
  isJournalRequestToken,
  pendingReplacementOfProblem,
} from './rollback-journal-pending-replacement.js';
import type { StackState } from './state.js';
import {
  isLeftLiveReads,
  isReaderCopy,
  type LeftLiveRead,
  type LeftLiveReaderCopy,
} from './rollback-journal-left-live-reads.js';

export {
  mergedLeftLiveCopies,
  mergedLeftLiveReads,
  type LeftLiveRead,
  type LeftLiveReaderCopy,
} from './rollback-journal-left-live-reads.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { displaySafe, safeMsg, UNRENDERABLE } from '../utils/display-safe.js';
import { describeJsonParseFailure, utf8ByteLength } from '../utils/json-parse-failure.js';
import { getLogger } from '../utils/logger.js';

/** The newest journal this cdkd reads. A journal is written at 1 unless it holds `leftLiveCopies`. */
export const ROLLBACK_JOURNAL_VERSION = 2;
/** The version of a journal with no `leftLiveCopies`, as every cdkd before 2 writes and reads it. */
export const ROLLBACK_JOURNAL_BASE_VERSION = 1;
/** The version `leftLiveCopies` takes: a cdkd that would drop them on a rewrite refuses it. */
export const LEFT_LIVE_COPIES_JOURNAL_VERSION = 2;

export type RollbackSegmentReason =
  | 'no-rollback-failure'
  | 'interrupted'
  | 'auto-rollback-started'
  | 'auto-rollback-clean'
  | 'nested-pending-parent';

export type RestoredMoves = Record<string, Record<string, string>>;

export type HeldCopies = Record<string, string[]>;

/** By logical id, the digest of the record a rollback put back (`restoredFingerprint`). */
export type RestoredRecords = Record<string, string>;

export interface JournalEvidence {
  recreatedCopies?: RestoredMoves;
  heldCopies?: HeldCopies;
  /** Replaces the segment's own, `{}` included. */
  leftCopies?: HeldCopies;
  /** Saved with `leftCopies`: the records of the segment's own ops its replay put back. */
  restored?: RestoredRecords;
  /** Unioned with the segment's own: only the segment's removal drops one. */
  leftLiveReads?: LeftLiveRead[];
  /** Unioned onto the segment below the one named (none for the oldest): only pops move them. */
  leftLiveCopies?: LeftLiveReaderCopy[];
}

export interface RollbackJournalSegment {
  runId?: string;
  timestamp: number;
  reason: RollbackSegmentReason;
  initialDeploy: boolean;
  roleArn?: string;
  cdkdVersion?: string;
  skipPrefix?: boolean;
  operations: CompletedOperation[];
  failedOperations?: FailedOperation[];
  previousOutputs?: { outputs: Record<string, unknown>; exportNames?: string[] };
  previousCrossStackReads?: Pick<StackState, 'imports' | 'outputReads'>;
  /** The child's `nestedStackTags` before the run; `{}` = none. Absent (older journal) = unknown. */
  previousNestedStackTags?: Record<string, Record<string, string>>;
  /** The child's `conditionVerdicts` before the run; `{}` = none. Absent (older journal) = unknown. */
  previousConditionVerdicts?: Record<string, { verdict: boolean; fingerprint: string }>;
  previousDependencies?: Record<string, string[]>;
  templateDependencies?: Record<string, string[]>;
  supersededLogicalIds?: string[];
  /**
   * The ids a removed newer segment's failed ops left as AWS holds them (no `--revert-failed`), each
   * with what its op's template read (`reads`, `[]` when unknown): AWS may hold part of that
   * deploy's update, whatever the record says (#9838). Carried like `supersededLogicalIds`; absent
   * when none, and an older cdkd ignores it.
   */
  failedNewerReads?: FailedNewerReads;
  /**
   * Those of `supersededLogicalIds` whose record the removed segment's rollback proved it put back,
   * so it reads nothing the newer deploy left. Absent = none proven.
   */
  restoredRecords?: RestoredRecords;
  /** On a replayed nested segment, saved with `leftCopies`: its own ops' records put back. */
  ownRestoredRecords?: RestoredRecords;
  /** Must be saved in the same write that pops the newer segment (interrupt safety). */
  restoredMoves?: RestoredMoves;
  /**
   * By logical id, the copies a reversal that ran re-created from an id (`{from: copy}`): the only
   * cross-run evidence a record's other copy is an op's own. Saved before the state save that
   * records the copy, and carried onto the older segment by the pop like `restoredMoves`.
   */
  recreatedCopies?: RestoredMoves;
  /**
   * By logical id, copies a newer segment's op left in the record on its new copy (its reversal
   * held, kept or left behind): no op of this segment or an older one takes one for its own, as ids
   * recur. Written onto the next older segment when the newer one is removed, carried like
   * `recreatedCopies`.
   */
  heldCopies?: HeldCopies;
  /**
   * A nested child's replayed segment: the copies its own ops left in the record (`{}` for none),
   * saved by the replay; the drop that removes it marks them on the older segment. Present means
   * replayed: a re-run reads it instead of deriving marks from the segment's ops.
   */
  leftCopies?: HeldCopies;
  /**
   * Addresses of secrets a newer segment's rollback made AWS regenerate: this segment's records
   * name an older version. Saved like `restoredMoves`.
   */
  regeneratedSecrets?: string[];
  /**
   * Per logical id, how a removed newer segment's reversal let its new copy go: a re-run warns of
   * a reader left on it from here once that segment is gone. Saved like `restoredMoves`.
   */
  deletedNewCopies?: Record<string, 'first' | 'after' | 'readopt' | 'gone'>;
  /**
   * What this segment's replay, or a newer one's, left live in AWS and dropped from state while it
   * reads an id: the moved-id cleanup keeps that id. Saved before each step's state save, carried
   * onto the older segment by the pop like `heldCopies`.
   */
  leftLiveReads?: LeftLiveRead[];
  /**
   * The copies a template's policy (`Retain`) left live, unnamed by state, as a newer segment's
   * rollback ended: neither this segment nor an older one changes what they read. Written here,
   * never on the segment whose rollback left them; the pop carries them onto the older segment.
   * Present only at `LEFT_LIVE_COPIES_JOURNAL_VERSION`.
   */
  leftLiveCopies?: LeftLiveReaderCopy[];
  importedResources?: ImportedResourceMark[];
}

/** resourceType is part of identity: two types can share a name-based physical id. */
export interface ImportedResourceMark {
  logicalId: string;
  physicalId: string;
  resourceType: string;
}

export interface RollbackJournal {
  journalVersion: number;
  stackName: string;
  region: string;
  segments: RollbackJournalSegment[];
}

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

export class UnknownRollbackJournalVersionError extends Error {
  readonly foundVersion: number;
  readonly stackName: string;
  constructor(foundVersion: number, stackName: string) {
    // Sanitize the message only; the stackName property stays raw for callers that key on it.
    super(
      `Rollback journal for '${safeJournalText(stackName)}' has journalVersion ${foundVersion}, ` +
        `but this cdkd only understands up to ${ROLLBACK_JOURNAL_VERSION}. ` +
        `Upgrade cdkd to roll this stack back.`
    );
    this.name = 'UnknownRollbackJournalVersionError';
    this.foundVersion = foundVersion;
    this.stackName = stackName;
  }
}

function safeJournalText(value: unknown): string {
  return displaySafe(value, { asciiOnly: true }) || UNRENDERABLE;
}

function isReversalFact(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    (r['newCopy'] === 'deleted' || r['newCopy'] === 'retained') &&
    (r['newCopyId'] === undefined ||
      (typeof r['newCopyId'] === 'string' && r['newCopyId'] !== '')) &&
    (r['oldCopy'] === 'recreated' || r['oldCopy'] === 'readopted') &&
    (r['newCopyDeleted'] === undefined ||
      (r['newCopy'] === 'deleted' &&
        (['first', 'after', 'readopt', 'gone'] as unknown[]).includes(r['newCopyDeleted'])))
  );
}

function refuseMalformedOperation(shownStack: string, where: string, op: unknown): void {
  const fail = (field: string, value: unknown, expected: string): never =>
    refuseMalformed(shownStack, `${where}.${field} must be ${expected} (got ${kind(value)}).`);
  if (typeof op !== 'object' || op === null || Array.isArray(op)) {
    refuseMalformed(shownStack, `${where} must be an object (got ${kind(op)}).`);
  }
  const o = op as Record<string, unknown>;
  if (typeof o['logicalId'] !== 'string' || o['logicalId'].length === 0) {
    fail('logicalId', o['logicalId'], 'a non-empty string');
  }
  if (typeof o['resourceType'] !== 'string') fail('resourceType', o['resourceType'], 'a string');
  if (typeof o['changeType'] !== 'string') fail('changeType', o['changeType'], 'a string');
  if (o['physicalId'] !== undefined && typeof o['physicalId'] !== 'string') {
    fail('physicalId', o['physicalId'], 'a string when present');
  }
  // Check type only when present: requiring presence would refuse journals cdkd itself wrote from
  // tolerated state records.
  const prev: unknown = o['previousState'];
  if (prev !== undefined) {
    if (typeof prev !== 'object' || prev === null || Array.isArray(prev)) {
      fail('previousState', prev, 'an object when present');
    }
    const p = prev as Record<string, unknown>;
    if (p['physicalId'] !== undefined && typeof p['physicalId'] !== 'string') {
      fail('previousState.physicalId', p['physicalId'], 'a string when present');
    }
    if (p['resourceType'] !== undefined && typeof p['resourceType'] !== 'string') {
      fail('previousState.resourceType', p['resourceType'], 'a string when present');
    }
    if (
      p['properties'] !== undefined &&
      (typeof p['properties'] !== 'object' ||
        p['properties'] === null ||
        Array.isArray(p['properties']))
    ) {
      fail('previousState.properties', p['properties'], 'an object when present');
    }
  }
  const own: unknown = o['properties'];
  if (own !== undefined && (typeof own !== 'object' || own === null || Array.isArray(own))) {
    fail('properties', own, 'an object when present');
  }
  const attempted: unknown = o['attemptedProperties'];
  if (
    attempted !== undefined &&
    (typeof attempted !== 'object' || attempted === null || Array.isArray(attempted))
  ) {
    fail('attemptedProperties', attempted, 'an object when present');
  }
  const provenance: unknown = o['attemptedReferenceProvenance'];
  if (
    provenance !== undefined &&
    (typeof provenance !== 'object' || provenance === null || Array.isArray(provenance))
  ) {
    fail('attemptedReferenceProvenance', provenance, 'an object when present');
  }
  const forward: unknown = o['forwardUnsettledValues'];
  if (
    forward !== undefined &&
    (typeof forward !== 'object' || forward === null || Array.isArray(forward))
  ) {
    fail('forwardUnsettledValues', forward, 'an object when present');
  }
  if (o['oldResourceRetained'] !== undefined && typeof o['oldResourceRetained'] !== 'boolean') {
    fail('oldResourceRetained', o['oldResourceRetained'], 'a boolean when present');
  }
  if (o['replacementOrphaned'] !== undefined) {
    if (!(['create-first', 'delete-first'] as unknown[]).includes(o['replacementOrphaned'])) {
      fail(
        'replacementOrphaned',
        o['replacementOrphaned'],
        'create-first or delete-first when present'
      );
    }
    if (o['changeType'] !== 'UPDATE') {
      refuseMalformed(shownStack, `${where}.replacementOrphaned is only valid on an UPDATE.`);
    }
  }
  if (o['wasReplaced'] !== undefined && typeof o['wasReplaced'] !== 'boolean') {
    fail('wasReplaced', o['wasReplaced'], 'a boolean when present');
  }
  if (o['oldPhysicalIdLeftForCleanup'] !== undefined && o['oldPhysicalIdLeftForCleanup'] !== true) {
    fail('oldPhysicalIdLeftForCleanup', o['oldPhysicalIdLeftForCleanup'], 'true when present');
  }
  if (o['oldPhysicalIdDeleteSent'] !== undefined && o['oldPhysicalIdDeleteSent'] !== true) {
    fail('oldPhysicalIdDeleteSent', o['oldPhysicalIdDeleteSent'], 'true when present');
  }
  if (
    o['nameGeneration'] !== undefined &&
    !(
      typeof o['nameGeneration'] === 'number' &&
      Number.isSafeInteger(o['nameGeneration']) &&
      o['nameGeneration'] >= 0
    )
  ) {
    fail('nameGeneration', o['nameGeneration'], 'a non-negative integer when present');
  }
  if (
    o['oldDeletedBeforeCreate'] !== undefined &&
    typeof o['oldDeletedBeforeCreate'] !== 'boolean'
  ) {
    fail('oldDeletedBeforeCreate', o['oldDeletedBeforeCreate'], 'a boolean when present');
  }
  if (o['forwardCopyLeft'] !== undefined && typeof o['forwardCopyLeft'] !== 'boolean') {
    fail('forwardCopyLeft', o['forwardCopyLeft'], 'a boolean when present');
  }
  const token: unknown = o['recreateToken'];
  if (token !== undefined && !(typeof token === 'string' && token !== '')) {
    fail('recreateToken', token, 'a non-empty string when present');
  }
  const recreated: unknown = o['recreatedPhysicalId'];
  if (recreated !== undefined && !(typeof recreated === 'string' && recreated !== '')) {
    fail('recreatedPhysicalId', recreated, 'a non-empty string when present');
  }
  if (o['cfnUpdatesInPlace'] !== undefined && o['cfnUpdatesInPlace'] !== true) {
    fail('cfnUpdatesInPlace', o['cfnUpdatesInPlace'], 'true when present');
  }
  if (o['nothingSent'] !== undefined && o['nothingSent'] !== true) {
    fail('nothingSent', o['nothingSent'], 'true when present');
  }
  if (o['copyDeleted'] !== undefined && o['copyDeleted'] !== true) {
    fail('copyDeleted', o['copyDeleted'], 'true when present');
  }
  const reversal: unknown = o['reversal'];
  if (reversal !== undefined && !isReversalFact(reversal)) {
    fail(
      'reversal',
      reversal,
      "an object with newCopy 'deleted' or 'retained', oldCopy 'recreated' or 'readopted', any newCopyId non-empty and any newCopyDeleted 'first', 'after', 'readopt' or 'gone' beside newCopy 'deleted'"
    );
  }
  const attempt = o['replacementAttempt'];
  if (attempt !== undefined && attempt !== 'old-untouched' && attempt !== 'old-delete-sent') {
    fail('replacementAttempt', attempt, "'old-untouched' or 'old-delete-sent' when present");
  }
  if (
    o['oldResourceMaySurvive'] !== undefined &&
    !(['kept', 'unconfirmed', 'deferred'] as unknown[]).includes(o['oldResourceMaySurvive'])
  ) {
    fail(
      'oldResourceMaySurvive',
      o['oldResourceMaySurvive'],
      'kept, unconfirmed or deferred when present'
    );
  }
  if (
    o['oldResourceIdentity'] !== undefined &&
    !(typeof o['oldResourceIdentity'] === 'string' && o['oldResourceIdentity'] !== '')
  ) {
    fail('oldResourceIdentity', o['oldResourceIdentity'], 'a non-empty string when present');
  }
  if (
    o['physicalIdRecoveredFromError'] !== undefined &&
    typeof o['physicalIdRecoveredFromError'] !== 'boolean'
  ) {
    fail(
      'physicalIdRecoveredFromError',
      o['physicalIdRecoveredFromError'],
      'a boolean when present'
    );
  }
  if (o['physicalIdRecoveredFromError'] !== undefined && o['changeType'] !== 'CREATE') {
    refuseMalformed(
      shownStack,
      `${where}.physicalIdRecoveredFromError is only valid on a CREATE (got changeType ${kind(o['changeType'])}).`
    );
  }
  const pending: unknown = o['pendingCloudControlRequest'];
  if (pending !== undefined) {
    const p = pending as Record<string, unknown>;
    if (
      typeof pending !== 'object' ||
      pending === null ||
      Array.isArray(pending) ||
      typeof p['requestToken'] !== 'string' ||
      !isJournalRequestToken(p['requestToken']) ||
      typeof p['abandonedAt'] !== 'number' ||
      !Number.isFinite(p['abandonedAt'])
    ) {
      fail(
        'pendingCloudControlRequest',
        pending,
        'an object with a Cloud Control requestToken and a numeric abandonedAt when present'
      );
    }
    if (
      o['changeType'] !== 'CREATE' ||
      o['physicalId'] !== undefined ||
      o['physicalIdRecoveredFromError'] !== undefined
    ) {
      refuseMalformed(
        shownStack,
        `${where}.pendingCloudControlRequest is only valid on a CREATE with no physicalId.`
      );
    }
  }
  const pendingOfProblem = pendingReplacementOfProblem(o['pendingReplacementOf'], pending);
  if (pendingOfProblem?.field !== undefined)
    fail(pendingOfProblem.field, o['pendingReplacementOf'], pendingOfProblem.text);
  if (pendingOfProblem?.field === undefined && pendingOfProblem !== undefined)
    refuseMalformed(shownStack, `${where}.${pendingOfProblem.text}`);
  const identity: unknown = o['createdResourceIdentity'];
  if (identity !== undefined) {
    if (typeof identity !== 'string' || identity === '') {
      fail('createdResourceIdentity', identity, 'a non-empty string when present');
    }
    if (typeof o['physicalIdRecoveredFromError'] !== 'boolean') {
      refuseMalformed(
        shownStack,
        `${where}.createdResourceIdentity is only valid on a CREATE carrying physicalIdRecoveredFromError.`
      );
    }
  }
  const unique: unknown = o['createdIdentifierUnique'];
  if (unique !== undefined) {
    if (typeof unique !== 'boolean')
      fail('createdIdentifierUnique', unique, 'a boolean when present');
    if (typeof o['physicalIdRecoveredFromError'] !== 'boolean' || o['provisionedBy'] !== 'cc-api') {
      refuseMalformed(
        shownStack,
        `${where}.createdIdentifierUnique is only valid on a Cloud Control CREATE carrying physicalIdRecoveredFromError.`
      );
    }
  }
  const nameTaken: unknown = o['nameTakenAtCreate'];
  const heldBy: unknown = o['nameHeldBy'];
  if (nameTaken !== undefined) {
    if (nameTaken !== true) fail('nameTakenAtCreate', nameTaken, 'true when present');
    if (
      o['changeType'] !== 'CREATE' ||
      o['physicalId'] !== undefined ||
      o['physicalIdRecoveredFromError'] !== undefined ||
      o['pendingCloudControlRequest'] !== undefined
    ) {
      refuseMalformed(
        shownStack,
        `${where}.nameTakenAtCreate is only valid on a CREATE with no physicalId.`
      );
    }
  }
  const ownMarked: unknown = o['ownUpdateMarked'];
  if (ownMarked !== undefined) {
    if (ownMarked !== true) fail('ownUpdateMarked', ownMarked, 'true when present');
    if (o['changeType'] !== 'UPDATE') {
      refuseMalformed(shownStack, `${where}.ownUpdateMarked is only valid on an UPDATE.`);
    }
  }
  const accepted: unknown = o['acceptedWrite'];
  if (accepted !== undefined) {
    if (accepted !== true) fail('acceptedWrite', accepted, 'true when present');
    if (o['changeType'] !== 'UPDATE') {
      refuseMalformed(shownStack, `${where}.acceptedWrite is only valid on an UPDATE.`);
    }
  }
  const viaSdk: unknown = o['updatedViaSdk'];
  if (viaSdk !== undefined) {
    if (viaSdk !== true) fail('updatedViaSdk', viaSdk, 'true when present');
    if (o['changeType'] !== 'UPDATE') {
      refuseMalformed(shownStack, `${where}.updatedViaSdk is only valid on an UPDATE.`);
    }
  }
  const changed: unknown = o['sentAsChanged'];
  if (changed !== undefined) {
    if (!Array.isArray(changed) || changed.some((key) => typeof key !== 'string')) {
      fail('sentAsChanged', changed, 'a list of strings when present');
    }
    if (o['changeType'] !== 'UPDATE') {
      refuseMalformed(shownStack, `${where}.sentAsChanged is only valid on an UPDATE.`);
    }
  }
  if (heldBy !== undefined) {
    if (typeof heldBy !== 'string' || heldBy === '') {
      fail('nameHeldBy', heldBy, 'a non-empty string when present');
    }
    if (nameTaken === undefined) {
      refuseMalformed(shownStack, `${where}.nameHeldBy is only valid beside nameTakenAtCreate.`);
    }
  }
  if (
    o['deletionPolicy'] !== undefined &&
    !(['Delete', 'Retain', 'Snapshot', 'RetainExceptOnCreate'] as unknown[]).includes(
      o['deletionPolicy']
    )
  ) {
    fail(
      'deletionPolicy',
      o['deletionPolicy'],
      'one of Delete, Retain, Snapshot, RetainExceptOnCreate when present'
    );
  }
  const replacedId: unknown = o['replacedPhysicalId'];
  const replacedType: unknown = o['replacedResourceType'];
  if (o['replacedResourceDeleted'] !== undefined && replacedId === undefined) {
    refuseMalformed(
      shownStack,
      `${where}.replacedResourceDeleted is only valid beside replacedPhysicalId.`
    );
  }
  if (replacedId !== undefined || replacedType !== undefined) {
    if (typeof replacedId !== 'string' || replacedId === '') {
      fail('replacedPhysicalId', replacedId, 'a non-empty string beside replacedResourceType');
    }
    if (typeof replacedType !== 'string' || replacedType === '') {
      fail('replacedResourceType', replacedType, 'a non-empty string beside replacedPhysicalId');
    }
    if (typeof o['physicalIdRecoveredFromError'] !== 'boolean') {
      refuseMalformed(
        shownStack,
        `${where}.replacedPhysicalId is only valid on a CREATE carrying physicalIdRecoveredFromError.`
      );
    }
    if (o['replacedResourceDeleted'] !== undefined && o['replacedResourceDeleted'] !== true) {
      fail('replacedResourceDeleted', o['replacedResourceDeleted'], 'true when present');
    }
    if (replacedId === o['physicalId']) {
      refuseMalformed(
        shownStack,
        `${where}.replacedPhysicalId must differ from the op's own physicalId.`
      );
    }
  }
  if (o['previousResourceType'] !== undefined && typeof o['previousResourceType'] !== 'string') {
    fail('previousResourceType', o['previousResourceType'], 'a string when present');
  }
  // provisionedBy is deliberately unvalidated: cdkd forwards whatever state held, so refusing it
  // could block a genuine rollback.
}

function kind(v: unknown): string {
  return v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
}

/** `reason` is the message without its remedy, for a caller whose remedy must differ. */
export class MalformedRollbackJournalError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(
      `${reason} Remove the stack's rollback-journal.json (next to its state.json) to discard it.`
    );
    this.reason = reason;
    this.name = 'MalformedRollbackJournalError';
  }
}

/** `detail` must never contain a journal value. */
function refuseMalformed(shownStack: string, detail: string): never {
  throw new MalformedRollbackJournalError(
    `Rollback journal for '${shownStack}' is malformed: ${detail}`
  );
}

// Every error the parser threw, mapped to whether the refused text names an access key.
const parseFailures = new WeakMap<object, { namesAccessKey: boolean }>();

/** The parser's verdict on an error it threw (`undefined` for any other error). */
export function rollbackJournalParseFailure(
  error: unknown
): { namesAccessKey: boolean } | undefined {
  return typeof error === 'object' && error !== null ? parseFailures.get(error) : undefined;
}

export function parseRollbackJournal(bodyString: string, stackName: string): RollbackJournal {
  try {
    return parseRollbackJournalBody(bodyString, stackName);
  } catch (error) {
    // A newer cdkd's journal is readable once upgraded; its error already says so.
    if (error instanceof Error && !(error instanceof UnknownRollbackJournalVersionError)) {
      parseFailures.set(error, { namesAccessKey: bodyString.includes('AWS::IAM::AccessKey') });
    }
    throw error;
  }
}

function parseRollbackJournalBody(bodyString: string, stackName: string): RollbackJournal {
  const shownStack = safeJournalText(stackName);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyString);
  } catch (err) {
    // Never put V8's parse message or `cause` in the error: it quotes input that carries resource
    // properties.
    getLogger().debug(
      safeMsg`Rollback journal for '${shownStack}' failed to parse: ${safeJournalText(describeAwsFailure(err).detail)}`
    );
    throw new Error(
      `Rollback journal for '${shownStack}' is not valid JSON: ` +
        `${describeJsonParseFailure(err, utf8ByteLength(bodyString))}`
    );
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`Rollback journal for '${shownStack}' is malformed (not an object).`);
  }
  const j = parsed as Partial<RollbackJournal>;
  if (typeof j.journalVersion !== 'number' || j.journalVersion < 1) {
    // No String(v): it throws on {"toString": null}. displaySafe renders null/undefined empty, so
    // name them first.
    const raw: unknown = j.journalVersion;
    const shown = safeJournalText(raw === null ? 'null' : raw === undefined ? 'undefined' : raw);
    throw new Error(
      `Rollback journal for '${shownStack}' has an invalid 'journalVersion' (${shown}).`
    );
  }
  if (j.journalVersion > ROLLBACK_JOURNAL_VERSION) {
    throw new UnknownRollbackJournalVersionError(j.journalVersion, stackName);
  }
  const version = j.journalVersion;
  if (!Array.isArray(j.segments)) {
    throw new Error(`Rollback journal for '${shownStack}' is missing a 'segments' array.`);
  }
  j.segments.forEach((segment: unknown, s) => {
    if (typeof segment !== 'object' || segment === null || Array.isArray(segment)) {
      refuseMalformed(shownStack, `segments[${s}] must be an object (got ${kind(segment)}).`);
    }
    const seg = segment as Record<string, unknown>;
    if (!Array.isArray(seg['operations'])) {
      refuseMalformed(
        shownStack,
        `segments[${s}].operations must be an array (got ${kind(seg['operations'])}).`
      );
    }
    seg['operations'].forEach((op: unknown, i) =>
      refuseMalformedOperation(shownStack, `segments[${s}].operations[${i}]`, op)
    );
    if (seg['failedOperations'] !== undefined) {
      if (!Array.isArray(seg['failedOperations'])) {
        refuseMalformed(
          shownStack,
          `segments[${s}].failedOperations must be an array when present ` +
            `(got ${kind(seg['failedOperations'])}).`
        );
      }
      seg['failedOperations'].forEach((op: unknown, i) =>
        refuseMalformedOperation(shownStack, `segments[${s}].failedOperations[${i}]`, op)
      );
    }
    const ids = seg['supersededLogicalIds'];
    if (
      ids !== undefined &&
      (!Array.isArray(ids) || !ids.every((id: unknown) => typeof id === 'string'))
    ) {
      refuseMalformed(
        shownStack,
        `segments[${s}].supersededLogicalIds must be an array of strings when present.`
      );
    }
    const failedReads = seg['failedNewerReads'];
    if (
      failedReads !== undefined &&
      (failedReads === null ||
        typeof failedReads !== 'object' ||
        Array.isArray(failedReads) ||
        !Object.entries(failedReads).every(
          ([logicalId, reads]: [string, unknown]) =>
            safeMoveKey(logicalId) &&
            Array.isArray(reads) &&
            reads.every((id: unknown) => typeof id === 'string')
        ))
    ) {
      refuseMalformed(
        shownStack,
        `segments[${s}].failedNewerReads must map logical ids to arrays of strings when present.`
      );
    }
    for (const field of ['restoredRecords', 'ownRestoredRecords'] as const) {
      const bag = seg[field];
      if (
        bag !== undefined &&
        (bag === null ||
          typeof bag !== 'object' ||
          Array.isArray(bag) ||
          !Object.values(bag).every((digest: unknown) => typeof digest === 'string'))
      ) {
        refuseMalformed(
          shownStack,
          `segments[${s}].${field} must be an object of strings when present.`
        );
      }
    }
    const regenerated = seg['regeneratedSecrets'];
    if (
      regenerated !== undefined &&
      (!Array.isArray(regenerated) || !regenerated.every((a: unknown) => typeof a === 'string'))
    ) {
      refuseMalformed(
        shownStack,
        `segments[${s}].regeneratedSecrets must be an array of strings when present.`
      );
    }
    const deletedNew = seg['deletedNewCopies'];
    if (
      deletedNew !== undefined &&
      (deletedNew === null ||
        typeof deletedNew !== 'object' ||
        Array.isArray(deletedNew) ||
        !Object.entries(deletedNew).every(
          ([logicalId, when]: [string, unknown]) =>
            safeMoveKey(logicalId) &&
            (['first', 'after', 'readopt', 'gone'] as unknown[]).includes(when)
        ))
    ) {
      refuseMalformed(
        shownStack,
        `segments[${s}].deletedNewCopies must map logical ids to 'first', 'after', 'readopt' or 'gone' when present.`
      );
    }
    for (const field of ['restoredMoves', 'recreatedCopies'] as const) {
      const moves = seg[field];
      if (
        moves !== undefined &&
        (moves === null ||
          typeof moves !== 'object' ||
          Array.isArray(moves) ||
          !Object.entries(moves).every(
            ([logicalId, pairs]: [string, unknown]) =>
              safeMoveKey(logicalId) &&
              pairs !== null &&
              typeof pairs === 'object' &&
              !Array.isArray(pairs) &&
              Object.entries(pairs).every(
                ([from, to]: [string, unknown]) =>
                  safeMoveKey(from) && typeof to === 'string' && to !== ''
              )
          ))
      ) {
        refuseMalformed(
          shownStack,
          `segments[${s}].${field} must map logical ids to {from: to} string maps when present.`
        );
      }
    }
    for (const field of ['heldCopies', 'leftCopies'] as const) {
      const heldCopies = seg[field];
      if (
        heldCopies !== undefined &&
        (heldCopies === null ||
          typeof heldCopies !== 'object' ||
          Array.isArray(heldCopies) ||
          !Object.entries(heldCopies).every(
            ([logicalId, ids]: [string, unknown]) =>
              safeMoveKey(logicalId) &&
              Array.isArray(ids) &&
              ids.every((id: unknown) => typeof id === 'string' && id !== '')
          ))
      ) {
        refuseMalformed(
          shownStack,
          `segments[${s}].${field} must map logical ids to arrays of physical ids when present.`
        );
      }
    }
    const copies: unknown = seg['leftLiveCopies'];
    if (
      copies !== undefined &&
      (version < LEFT_LIVE_COPIES_JOURNAL_VERSION ||
        !Array.isArray(copies) ||
        !copies.every(isReaderCopy))
    ) {
      refuseMalformed(
        shownStack,
        `segments[${s}].leftLiveCopies must be an array of { logicalId, physicalId, resourceType } in a journalVersion ${LEFT_LIVE_COPIES_JOURNAL_VERSION} journal.`
      );
    }
    // A copy that names no reads may read anything: it holds as one whose reads are unknown.
    if (Array.isArray(copies)) {
      seg['leftLiveCopies'] = (copies as LeftLiveReaderCopy[]).map((copy) =>
        copy.reads === undefined && copy.readsUnknown !== true
          ? { ...copy, readsUnknown: true as const }
          : copy
      );
    }
    if (seg['leftLiveReads'] !== undefined && !isLeftLiveReads(seg['leftLiveReads'])) {
      refuseMalformed(
        shownStack,
        `segments[${s}].leftLiveReads must be an array of { logicalId, physicalId, readers } when present.`
      );
    }
    if (
      seg['importedResources'] !== undefined &&
      (!Array.isArray(seg['importedResources']) ||
        !seg['importedResources'].every(
          (m: unknown) =>
            typeof m === 'object' &&
            m !== null &&
            typeof (m as Record<string, unknown>)['logicalId'] === 'string' &&
            typeof (m as Record<string, unknown>)['physicalId'] === 'string' &&
            typeof (m as Record<string, unknown>)['resourceType'] === 'string'
        ))
    ) {
      refuseMalformed(
        shownStack,
        `segments[${s}].importedResources must be an array of { logicalId, physicalId, resourceType } strings when present.`
      );
    }
    if (seg['runId'] !== undefined && typeof seg['runId'] !== 'string') {
      refuseMalformed(
        shownStack,
        `segments[${s}].runId must be a string when present (got ${kind(seg['runId'])}).`
      );
    }
    if (seg['skipPrefix'] !== undefined && typeof seg['skipPrefix'] !== 'boolean') {
      refuseMalformed(
        shownStack,
        `segments[${s}].skipPrefix must be a boolean when present (got ${kind(seg['skipPrefix'])}).`
      );
    }
    const reads: unknown = seg['previousCrossStackReads'];
    if (reads !== undefined) {
      if (typeof reads !== 'object' || reads === null || Array.isArray(reads)) {
        refuseMalformed(
          shownStack,
          `segments[${s}].previousCrossStackReads must be an object (got ${kind(reads)}).`
        );
      }
      for (const field of ['imports', 'outputReads']) {
        const list: unknown = (reads as Record<string, unknown>)[field];
        if (list !== undefined && !Array.isArray(list)) {
          refuseMalformed(
            shownStack,
            `segments[${s}].previousCrossStackReads.${field} must be an array when present ` +
              `(got ${kind(list)}).`
          );
        }
        (Array.isArray(list) ? (list as unknown[]) : []).forEach((entry, i) => {
          const where = `segments[${s}].previousCrossStackReads.${field}[${i}]`;
          if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
            refuseMalformed(shownStack, `${where} must be an object (got ${kind(entry)}).`);
          }
          const region: unknown = (entry as Record<string, unknown>)['sourceRegion'];
          if (region !== undefined && typeof region !== 'string') {
            refuseMalformed(
              shownStack,
              `${where}.sourceRegion must be a string when present (got ${kind(region)}).`
            );
          }
        });
      }
    }
    for (const field of ['previousDependencies', 'templateDependencies']) {
      const lists: unknown = seg[field];
      if (
        lists !== undefined &&
        (typeof lists !== 'object' ||
          lists === null ||
          Array.isArray(lists) ||
          !Object.values(lists).every(
            (list: unknown) =>
              Array.isArray(list) && list.every((id: unknown) => typeof id === 'string')
          ))
      ) {
        refuseMalformed(
          shownStack,
          `segments[${s}].${field} must map logical ids to string arrays when present.`
        );
      }
    }
    const tags: unknown = seg['previousNestedStackTags'];
    if (
      tags !== undefined &&
      (typeof tags !== 'object' ||
        tags === null ||
        Array.isArray(tags) ||
        !Object.values(tags).every(
          (row: unknown) =>
            typeof row === 'object' &&
            row !== null &&
            !Array.isArray(row) &&
            Object.values(row).every((value: unknown) => typeof value === 'string')
        ))
    ) {
      refuseMalformed(
        shownStack,
        `segments[${s}].previousNestedStackTags must map logical ids to string maps when present.`
      );
    }
    const verdicts: unknown = seg['previousConditionVerdicts'];
    if (
      verdicts !== undefined &&
      (typeof verdicts !== 'object' ||
        verdicts === null ||
        Array.isArray(verdicts) ||
        !Object.values(verdicts).every(
          (entry: unknown) =>
            typeof entry === 'object' &&
            entry !== null &&
            typeof (entry as Record<string, unknown>)['verdict'] === 'boolean' &&
            typeof (entry as Record<string, unknown>)['fingerprint'] === 'string'
        ))
    ) {
      refuseMalformed(
        shownStack,
        `segments[${s}].previousConditionVerdicts must map condition names to { verdict, fingerprint } when present.`
      );
    }
    const prevOut: unknown = seg['previousOutputs'];
    if (prevOut !== undefined) {
      const outputs: unknown =
        typeof prevOut === 'object' && prevOut !== null && !Array.isArray(prevOut)
          ? (prevOut as Record<string, unknown>)['outputs']
          : undefined;
      if (typeof outputs !== 'object' || outputs === null || Array.isArray(outputs)) {
        refuseMalformed(
          shownStack,
          `segments[${s}].previousOutputs.outputs must be an object (got ${kind(outputs)}).`
        );
      }
      const names: unknown = (prevOut as Record<string, unknown>)['exportNames'];
      if (
        names !== undefined &&
        (!Array.isArray(names) || names.some((n: unknown) => typeof n !== 'string'))
      ) {
        refuseMalformed(
          shownStack,
          `segments[${s}].previousOutputs.exportNames must be a string array when present.`
        );
      }
    }
  });
  return {
    journalVersion: j.journalVersion,
    stackName: j.stackName ?? stackName,
    region: j.region ?? '',
    segments: j.segments,
  };
}

/** A failed op's id and what its template read, as `failedNewerReads` holds them. */
export type FailedNewerReads = Record<string, string[]>;

/** `reads` as the ops `withFailedNewerReads` takes. */
export const failedNewerEntries = (reads: Readonly<FailedNewerReads> | undefined) =>
  Object.entries(reads ?? {}).map(([logicalId, ids]) => ({ logicalId, reads: ids }));

/** `into` with `ops`' ids and reads added: `[]` where an op's reads are unknown (an older journal). */
export function withFailedNewerReads(
  into: Readonly<FailedNewerReads> | undefined,
  ops: Iterable<{ readonly logicalId: string; readonly reads?: readonly string[] | undefined }>
): FailedNewerReads {
  const out = new Map<string, Set<string>>(
    Object.entries(into ?? {}).map(([id, reads]) => [id, new Set(reads)])
  );
  for (const op of ops) {
    const reads = out.get(op.logicalId) ?? new Set<string>();
    for (const id of Array.isArray(op.reads) ? op.reads : []) reads.add(id);
    out.set(op.logicalId, reads);
  }
  return Object.fromEntries([...out].map(([id, reads]) => [id, [...reads].sort()]));
}

/**
 * `constructor` and `prototype` are legitimate ids; only the empty string and `__proto__` are
 * refused.
 */
export function safeMoveKey(key: string): boolean {
  return key !== '' && key !== '__proto__';
}

/** Whether two sets of held copies name the same copies, in any order. */
export function sameHeldCopies(a: HeldCopies, b: HeldCopies): boolean {
  const ids = (h: HeldCopies) =>
    Object.entries(h).flatMap(([id, c]) => c.map((x) => JSON.stringify([id, x])));
  const [x, y] = [new Set(ids(a)), new Set(ids(b))];
  return x.size === y.size && [...x].every((k) => y.has(k));
}
