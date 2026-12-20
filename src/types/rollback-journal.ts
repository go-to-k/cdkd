/**
 * Rollback journal (issue #1183).
 *
 * Persists the exact in-memory `CompletedOperation[]` of a failed /
 * interrupted / about-to-auto-rollback deploy so `cdkd rollback` can revert
 * it later, driving the SAME rollback executor the in-process path uses.
 *
 * Key: `s3://bucket/{prefix}/{stackName}/{region}/rollback-journal.json`, a
 * sibling of `state.json`. Deliberately NOT part of the state schema:
 *
 * - No `StackState.version` bump (no v9) — old binaries reading state are
 *   unaffected, and the `integ-schema-migration` gate is not triggered.
 * - Not under the `deployments/` prefix — that layer intentionally survives
 *   destroy (#808); the journal must not (it is deleted on deploy success /
 *   destroy / state destroy; a CLEAN automatic rollback settles it to a
 *   failed-only segment instead — issue #1208).
 * - Carries resolved properties, the same sensitivity class as `state.json`
 *   itself (documented in state-management.md).
 *
 * No optimistic-locking / ETag protocol: every writer holds the stack lock
 * (the deploy engine through the catch block; the rollback command for its
 * whole replay).
 */

import type { CompletedOperation, FailedOperation } from '../deployment/rollback-executor.js';
import {
  isJournalRequestToken,
  pendingReplacementOfProblem,
} from './rollback-journal-pending-replacement.js';
import type { StackState } from './state.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { displaySafe, safeMsg, UNRENDERABLE } from '../utils/display-safe.js';
import { describeJsonParseFailure, utf8ByteLength } from '../utils/json-parse-failure.js';
import { getLogger } from '../utils/logger.js';

/**
 * Journal format version, INDEPENDENT of the state schema. An unknown value
 * on read is a hard error telling the user to upgrade cdkd (forward-compat
 * guard, mirrors state-schema handling).
 */
export const ROLLBACK_JOURNAL_VERSION = 1;

/** Why a segment was recorded (informational; drives no branching on read). */
export type RollbackSegmentReason =
  | 'no-rollback-failure' // deploy failed with --no-rollback (or output-resolution failed)
  | 'interrupted' // deploy interrupted by SIGINT
  | 'auto-rollback-started' // written before an automatic in-process rollback
  // issue #1208: the automatic rollback replayed CLEANLY, so the completed
  // ops are already reverted — only the failed in-flight op(s) are retained
  // (`operations: []` + `failedOperations`) so `cdkd rollback --revert-failed`
  // still works in the default deploy flow. The next successful deploy
  // deletes the journal, bounding how long this segment lingers. ADDITIVE
  // value, no journalVersion bump (reason is informational on read).
  | 'auto-rollback-clean'
  // issue #3754: a NESTED child's deploy SUCCEEDED, but its parent's deploy is
  // still running and may yet roll back. The segment keeps the child's
  // completed ops (possibly none) so the parent's revert of the
  // `AWS::CloudFormation::Stack` row can replay them instead of re-deploying a
  // template. Correlated to the parent's segment by `runId`; the root deploy
  // deletes every descendant journal when it succeeds. ADDITIVE value.
  | 'nested-pending-parent';

/**
 * One failed deploy attempt's worth of completed operations. Segments are
 * ordered oldest -> newest; `cdkd rollback` replays them newest-first (each
 * segment's ops are relative to the state that existed before that segment's
 * deploy, so newest-first sequential replay composes with no merge logic).
 */
/** go-to-k/cdkd#7746: logical id -> { moved-from id: moved-to id }. */
export type RestoredMoves = Record<string, Record<string, string>>;

export interface RollbackJournalSegment {
  /**
   * The `deployments` runId of the failed deploy, taken from the engine's
   * active `DeploymentEventsStore` recorder (may be absent under `--dry-run`
   * or when no recorder was wired).
   */
  runId?: string;
  /** Epoch ms when the segment was recorded. */
  timestamp: number;
  reason: RollbackSegmentReason;
  /**
   * True when the failed deploy was the FIRST deploy (loadState returned no
   * prior state / currentEtag undefined). Drives the terminal `state.json`
   * deletion in the command.
   */
  initialDeploy: boolean;
  /** Informational: the --role-arn the deploy ran with, if any. */
  roleArn?: string;
  /** The cdkd version that recorded the segment. */
  cdkdVersion?: string;
  /**
   * Issue #4018: the "skip the stack-name prefix on user-supplied physical
   * names" flag the failed deploy ran under (`getCurrentSkipPrefix()` at write
   * time, i.e. `--prefix-user-supplied-names` / its env / cdk.json resolved by
   * `resolveSkipPrefix`). `cdkd rollback` replays the segment inside
   * `withSkipPrefix(<this>)`, so a re-create sends the name the deploy's
   * in-process rollback would have sent. ADDITIVE, no `journalVersion` bump:
   * absent on a segment an older cdkd wrote, where the replay falls back to
   * `resolveSkipPrefix()` and warns.
   */
  skipPrefix?: boolean;
  /** `CompletedOperation[]`, serialized verbatim, in completion order. */
  operations: CompletedOperation[];
  /**
   * The operation(s) that FAILED mid-deploy (issue #1198) — usually one.
   * ADDITIVE field, no `journalVersion` bump: an older binary reading this
   * journal simply ignores it (its replay only consults `operations`).
   * Consumed only by `cdkd rollback --revert-failed`, which is opt-in
   * because the failed resource's remote state is unknown.
   */
  failedOperations?: FailedOperation[];
  /**
   * Issue #3754, `nested-pending-parent` segments only: the child's PERSISTED
   * `outputs` (and `exportNames`) from BEFORE the child deploy that recorded
   * the segment. Replaying the ops restores the resources; this restores what
   * the child publishes, which the ops do not carry. Copied from the loaded
   * state record, so it holds what `state.json` held — the same redaction.
   * ADDITIVE, no `journalVersion` bump: an older binary ignores it.
   */
  previousOutputs?: { outputs: Record<string, unknown>; exportNames?: string[] };
  /**
   * Issue #3754, `nested-pending-parent` segments only: the child's
   * `imports` / `outputReads` from BEFORE the deploy. The replay restores them
   * with the outputs, and adds them to the producer regions its cross-region
   * secret refusal consults (issue #2057), since the record it replays over
   * holds only the reads of the deploy being undone. ADDITIVE, no bump.
   */
  previousCrossStackReads?: Pick<StackState, 'imports' | 'outputReads'>;
  /**
   * go-to-k/cdkd#6314, `nested-pending-parent` segments only: the
   * `dependencies` of each record no op of the child deploy rewrote but whose
   * list its success refresh trimmed (removals only), as they were before. A
   * failed parent's revert puts them back, so a child reverted to the old
   * template keeps that template's ordering. ADDITIVE, no bump.
   */
  previousDependencies?: Record<string, string[]>;
  /**
   * go-to-k/cdkd#6314, `nested-pending-parent` segments only: the full list
   * the child's template derives for each record whose saved list lacks some
   * of it (the child's refresh only drops ids). The ROOT's success writes
   * them onto the child's records, once no parent can revert the child any
   * more. ADDITIVE, no bump.
   */
  templateDependencies?: Record<string, string[]>;
  /**
   * go-to-k/cdkd#4402: logical ids whose failed attempts — in this segment and
   * every older one — a NEWER segment superseded before it was removed. The
   * removed segment's completed ops were what told `priorAttemptsInJournal`
   * those earlier attempts were resolved (they recorded the resource, whether
   * or not the removal followed their revert); the backend carries their ids
   * here, onto the nearest older remaining segment, so a removed adoption does
   * not resurrect the attempt it adopted. Read at the END of this segment.
   * ADDITIVE, no `journalVersion` bump: an older binary ignores it.
   */
  supersededLogicalIds?: string[];
  /**
   * go-to-k/cdkd#7746: the physical ids (and ARNs) a NEWER segment's `cdkd
   * rollback` replay moved, by the logical id whose reversal moved them
   * (from -> to), carried here in the same write that popped that segment. A
   * re-run of this segment starts its moves from these, so a record that
   * replay put back still reads as this segment's copy after an interrupt.
   * ADDITIVE, no `journalVersion` bump: an older binary ignores it.
   */
  restoredMoves?: RestoredMoves;
  /**
   * go-to-k/cdkd#4523: the resources `cdkd import` adopted AFTER this segment
   * was recorded — the logical id, the physical id the import wrote, and the
   * resource type — written onto every segment holding an op of that logical
   * id. The replay runs NONE of this segment's ops of a marked id:
   *
   *   - an op naming the same physical id and type described the resource the
   *     import put in state (ADOPTED): left alone silently. A completed CREATE
   *     of an explicitly named resource would otherwise DELETE it;
   *   - any other op of the id described a resource the import DISPLACED from
   *     the record: left alone with a warning (the run exits 2), since every
   *     replay of it would act on, or rewrite, the imported record.
   *
   * A segment a later deploy pushes does not carry the mark, and replays
   * normally. Evidence-keyed on purpose: no generic physical-id or type guard
   * in the classifiers, which also see reverse-replacement chains that re-id a
   * resource with no import involved.
   * ADDITIVE, no `journalVersion` bump: an older binary ignores it.
   */
  importedResources?: ImportedResourceMark[];
}

/**
 * One `cdkd import` adoption recorded on a journal segment (go-to-k/cdkd#4523).
 * `resourceType` is part of the identity: two types can share a name-based
 * physical id, so a Type change under a stable logical id must not let an
 * import of the NEW type cover an op of the OLD one.
 */
export interface ImportedResourceMark {
  logicalId: string;
  physicalId: string;
  resourceType: string;
}

/** On-disk shape of `rollback-journal.json`. */
export interface RollbackJournal {
  journalVersion: number;
  stackName: string;
  region: string;
  segments: RollbackJournalSegment[];
}

/**
 * go-to-k/cdkd#4523: split a segment's completed or failed ops by the
 * segment's import marks ({@link RollbackJournalSegment.importedResources}):
 * `imported` (the op recorded the very resource the import adopted),
 * `displaced` (another op of a marked logical id), and `replay` (the rest).
 * Neither of the first two is replayed; a caller reports `displaced` as a
 * warning. Every site that plans or replays a JOURNAL segment's ops goes
 * through this first.
 *
 * `except` holds logical ids the user named explicitly (`--orphan`): those are
 * never set aside, so the flag is honoured on an imported id too.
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
    // A replacement that KEPT its old resource left a second resource behind:
    // adopting the new one must not silence it (see `retainedOldPhysicalId`).
    else if (ofId.some((m) => isMarkFor(m, op)) && retainedOldPhysicalId(op) === undefined) {
      imported.push(op);
    } else displaced.push(op);
  }
  return { replay, imported, displaced };
}

/** What a journal op carries that names a resource — completed and failed ops alike. */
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

/**
 * The physical id the op's OWN record names: `physicalId`, or — for a DELETE,
 * which carries none — the id of the record it deleted (or kept, under
 * `DeletionPolicy: Retain`). `undefined` when the op names no resource.
 */
export function journalOpPhysicalId(op: JournalOpIdentitySource): string | undefined {
  if (op.physicalId !== undefined) return op.physicalId;
  const prev = op.previousState?.physicalId;
  return op.changeType === 'DELETE' && typeof prev === 'string' && prev !== '' ? prev : undefined;
}

/**
 * The OLD resource a replacement UPDATE may have KEPT alive, when it is a
 * resource other than the op's own: another physical id, or the same
 * name-based id under another TYPE (a Type change that kept its name). An
 * import of the op's NEW resource leaves this one running and untracked, so
 * the op is reported (displaced), naming it, rather than adopted silently.
 *
 * Only an explicit `oldResourceRetained: false` — the verdict a current binary
 * stamps on every completed UPDATE — says the old resource is gone, and not
 * beside `oldResourceMaySurvive` (its cleanup delete was unconfirmed,
 * go-to-k/cdkd#2631). A FAILED
 * op never carries the verdict, and `previousState.updateReplacePolicy` is the
 * stale pre-#2603 read (a deploy that ADDS Retain records it absent), so an
 * absent verdict counts as kept: the op warns instead of adopting silently.
 */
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
 * Does `mark` name the resource `op` itself recorded ({@link journalOpPhysicalId}):
 * logical id, physical id and type? A replacement's OLD resource is
 * deliberately NOT an identity: an import that put the old resource back
 * leaves the replacement's NEW one running, so the op is reported (displaced,
 * naming the new id) rather than adopted silently.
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

/** Thrown when a journal's `journalVersion` is newer than this binary knows. */
export class UnknownRollbackJournalVersionError extends Error {
  readonly foundVersion: number;
  readonly stackName: string;
  constructor(foundVersion: number, stackName: string) {
    // The MESSAGE is sanitized; the `stackName` PROPERTY stays raw, because a
    // property is a value a caller may key on and a message is only ever
    // shown (issue #3064). `foundVersion` is already narrowed to a number by
    // the parser's guard above this throw.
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

/**
 * One spelling of "this value came from an S3 key or a rollback-journal record,
 * and is about to be interpolated into a message a terminal will render"
 * (issue #3064). Call it for a stack name, a parse detail, or a journal field.
 * `grep safeJournalText` answers the scope; this comment does not.
 */
function safeJournalText(value: unknown): string {
  return displaySafe(value, { asciiOnly: true }) || UNRENDERABLE;
}

/**
 * The per-operation shape check (issue #3140). The journal is an unchecked
 * cast beyond `journalVersion` and `segments` being an array, and the
 * executor keys EVERY lookup on `op.logicalId` -- `stateResources[..]`,
 * `orphanLogicalIds.has(..)`, the events it records -- so a non-string id
 * planted in the bucket either coerces at each lookup (`123` finds the
 * record named `'123'`) or throws a raw `TypeError` at the first one (an
 * object whose `toString` is not callable, the issue #2947 shape). Refused
 * HERE, once, so no downstream reader has to remember; the executor keeps its
 * own `typeof` guard on the one pasted command as defense-in-depth, because
 * the deploy engine's in-process rollback reaches it without this parser.
 *
 * Only the fields a lookup or a route is keyed on: `logicalId` (non-empty
 * string), `resourceType` (string), `changeType` (string -- an unknown value
 * lands on the executor's UPDATE arm by design, pinned by a case there), and
 * `physicalId` when present (string). `previousState` and the rest stay as
 * they were; a bad value there fails the op it belongs to, not the parse.
 *
 * The refusal names the INDEX and the TYPE, never the value -- there is
 * nothing to sanitize, so nothing to get wrong.
 */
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
  // The NESTED records (issue #3149), each TYPE-when-present rather than
  // required: `previousState` is forwarded verbatim from the state record
  // (`deploy-engine/execute.ts`'s and `deploy-engine/execute/provision-node.ts`'s `currentState.resources[logicalId]`), which
  // `parseStateBody` deliberately does not validate, so requiring a field to
  // be PRESENT here would turn a state-side tolerance into a journal-side
  // refusal of a journal cdkd itself wrote.
  //
  // What IS refused is the shape no handling can make correct: a non-object
  // `previousState` loses the whole desired bag, and every arm coalesces
  // (`desiredProps ?? {}`), so the provider is handed an EMPTY desired bag
  // over a LIVE resource -- a patch provider then removes every property.
  // (Not `undefined`: issue #3149's body said so and the review measured the
  // `??`.) A non-object `properties` hands the provider a STRING where a bag
  // belongs, and `physicalId` / `resourceType` are rendered, compared AND
  // written back into `state.json`.
  //
  // The TYPE checks do refuse a journal cdkd itself wrote off a hand-edited
  // record (a state `physicalId: 7` is tolerated by `parseStateBody` and
  // refused here) -- that is the governing clause doing its job, not an
  // exception to it. Only PRESENCE is left to the state boundary: an absent
  // field reaches every arm without a type error, and whether the arm then
  // does the RIGHT thing is a separate defect -- for `properties` it is not
  // (`desiredProps ?? {}` hands the provider an empty desired bag), which is
  // issue #3149's sibling go-to-k/cdkd#3203 rather than a reason to refuse a
  // journal cdkd itself wrote.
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
  // `properties` is the COMPLETED-op twin of `attemptedProperties` below:
  // `provider.delete(logicalId, physicalId, resourceType, op.properties, ..)`
  // on the rolled-back-CREATE arm reads it for the auto-delete tag, the
  // `EmptyOnDelete` gate and final-snapshot gating, in the same argument
  // position. Refusing one and not the other would be arbitrary.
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
  // go-to-k/cdkd#8726: the completed UPDATE's template values of the keys it
  // left unsettled, read by the revert's re-send as `attemptedProperties` is.
  const forward: unknown = o['forwardUnsettledValues'];
  if (
    forward !== undefined &&
    (typeof forward !== 'object' || forward === null || Array.isArray(forward))
  ) {
    fail('forwardUnsettledValues', forward, 'an object when present');
  }
  // `oldResourceRetained` is the one nested flag cdkd COMPUTES rather than
  // forwards (`retainedOldOnReplacement.has(..)`), so a non-boolean is a
  // planted value, never a tolerated one -- and it selects the readopt arm
  // through `??`, where a truthy `"no"` skips the re-create and re-points
  // state at the old physical id.
  if (o['oldResourceRetained'] !== undefined && typeof o['oldResourceRetained'] !== 'boolean') {
    fail('oldResourceRetained', o['oldResourceRetained'], 'a boolean when present');
  }
  // go-to-k/cdkd#4604: COMPUTED by the engine on a failed replacement UPDATE;
  // it turns the force-revert off.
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
  // go-to-k/cdkd#4615: COMPUTED from the provider's answer; it picks the
  // in-place revert arm over the reverse-replacement one.
  if (o['wasReplaced'] !== undefined && typeof o['wasReplaced'] !== 'boolean') {
    fail('wasReplaced', o['wasReplaced'], 'a boolean when present');
  }
  // go-to-k/cdkd#6120: COMPUTED from the provider's answer; it picks the
  // in-place revert arm over the reverse-replacement one.
  if (o['oldPhysicalIdLeftForCleanup'] !== undefined && o['oldPhysicalIdLeftForCleanup'] !== true) {
    fail('oldPhysicalIdLeftForCleanup', o['oldPhysicalIdLeftForCleanup'], 'true when present');
  }
  // go-to-k/cdkd#5064 phase 2: COMPUTED by the engine on a replacement; a
  // rollback raises the restored record's high-water mark to it, so anything
  // but a non-negative integer would be written into state.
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
  // go-to-k/cdkd#4690: COMPUTED by the engine; a truthy non-boolean would
  // delete the live new resource before the re-create.
  if (
    o['oldDeletedBeforeCreate'] !== undefined &&
    typeof o['oldDeletedBeforeCreate'] !== 'boolean'
  ) {
    fail('oldDeletedBeforeCreate', o['oldDeletedBeforeCreate'], 'a boolean when present');
  }
  // go-to-k/cdkd#2631: COMPUTED by the engine; it sends the replay to an AWS
  // read of the old resource instead of the re-create.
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
  // go-to-k/cdkd#6621: COMPUTED by the engine; the rollback compares it to a
  // live read, so a non-string would refuse every re-adopt.
  if (
    o['oldResourceIdentity'] !== undefined &&
    !(typeof o['oldResourceIdentity'] === 'string' && o['oldResourceIdentity'] !== '')
  ) {
    fail('oldResourceIdentity', o['oldResourceIdentity'], 'a non-empty string when present');
  }
  // go-to-k/cdkd#1710: both COMPUTED by the deploy engine and both select a
  // `--revert-failed` delete arm for a resource no state record holds, so a
  // value outside their shape is planted. A misspelled policy would otherwise
  // fall through to a plain delete.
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
  // Only a failed CREATE can have made a resource no record holds; on any
  // other op the flag would aim a CREATE's delete arm at it.
  if (o['physicalIdRecoveredFromError'] !== undefined && o['changeType'] !== 'CREATE') {
    refuseMalformed(
      shownStack,
      `${where}.physicalIdRecoveredFromError is only valid on a CREATE (got changeType ${kind(o['changeType'])}).`
    );
  }
  // go-to-k/cdkd#3252: COMPUTED by the deploy engine. The token is SENT to
  // Cloud Control on the next run and a SUCCESS turns the op into a proven
  // orphan, so it is refused anywhere but a CREATE that names no resource yet.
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
  // go-to-k/cdkd#8770: beside a pending request only (rollback-journal-pending-replacement.ts).
  const pendingOfProblem = pendingReplacementOfProblem(o['pendingReplacementOf'], pending);
  if (pendingOfProblem?.field !== undefined)
    fail(pendingOfProblem.field, o['pendingReplacementOf'], pendingOfProblem.text);
  if (pendingOfProblem?.field === undefined && pendingOfProblem !== undefined)
    refuseMalformed(shownStack, `${where}.${pendingOfProblem.text}`);
  // go-to-k/cdkd#4655: COMPUTED from the provider's read, on a proven orphan
  // only; it is compared, never sent to AWS.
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
  // go-to-k/cdkd#3252: COMPUTED by the settle; it lets a delete skip the
  // identity proof, so it is refused anywhere but a Cloud Control proven orphan.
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
  // go-to-k/cdkd#7367: COMPUTED by the deploy engine on a CREATE AWS refused
  // for a taken name. Advice only, but it says nothing was created, so it is
  // refused anywhere a resource may have been made.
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
  // go-to-k/cdkd#8662: COMPUTED by the deploy engine from its run's marks. It
  // makes `--revert-failed` re-create a gone resource, so it is refused
  // anywhere but an UPDATE.
  const ownMarked: unknown = o['ownUpdateMarked'];
  if (ownMarked !== undefined) {
    if (ownMarked !== true) fail('ownUpdateMarked', ownMarked, 'true when present');
    if (o['changeType'] !== 'UPDATE') {
      refuseMalformed(shownStack, `${where}.ownUpdateMarked is only valid on an UPDATE.`);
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
  // go-to-k/cdkd#4604: COMPUTED by the deploy engine, as a pair, on a proven
  // orphan only. They let the classifier delete the orphan beside the record
  // they name, so anything outside that shape is planted.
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
    // `physicalIdRecoveredFromError` is itself refused off a CREATE above.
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
  // Issue #2668: this value picks the PROVIDER a replacement's re-create is
  // dispatched at, so a non-string is refused here rather than coerced there.
  if (o['previousResourceType'] !== undefined && typeof o['previousResourceType'] !== 'string') {
    fail('previousResourceType', o['previousResourceType'], 'a string when present');
  }
  // NOT refused, deliberately: `provisionedBy`. cdkd forwards whatever the
  // state record carried (`newResources[..]?.provisionedBy ?? previousState
  // ?.provisionedBy`), so refusing the enum would lock `cdkd rollback` out of
  // a journal cdkd itself wrote from a record `parseStateBody` tolerates.
  // An unrecognised value routes to the SDK provider -- `=== 'cc-api'` is the
  // only test any consumer makes -- and is then persisted and rendered
  // through `safeId` / `formatAttributeValue`. It IS written into state.json
  // by the rollback even when the planted journal put it there (the review
  // corrected an earlier claim that state.json "already held it"), which
  // changes no route and no ARN. Nothing throws and nothing is
  // mis-provisioned, so the discriminator is the one above: refuse what no
  // handling can make correct, tolerate what the state boundary tolerates.
}

/** The TYPE of a JSON-derived value, for a refusal that must not echo the value. */
function kind(v: unknown): string {
  return v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
}

/**
 * The one spelling of a malformed-journal refusal. `detail` is built from
 * indices, field names and `kind()` words only -- never a journal value -- and
 * every refusal names the way out, as `UnknownRollbackJournalVersionError`
 * names `Upgrade cdkd`: the journal is a sibling of `state.json`, so removing
 * that one object discards it (`cdkd destroy` sweeps it as well), and no
 * other stack is affected because `cdkd rollback` never parses another
 * stack's journal. The same text reaches the deploy engine's `Failed to write
 * rollback journal` warning, since appending a segment parses the existing
 * journal first.
 */
function refuseMalformed(shownStack: string, detail: string): never {
  throw new Error(
    `Rollback journal for '${shownStack}' is malformed: ${detail} ` +
      `Remove the stack's rollback-journal.json (next to its state.json) to discard it.`
  );
}

/**
 * Parse + validate a journal body. Throws
 * {@link UnknownRollbackJournalVersionError} on a newer version, and a plain
 * Error on a structurally-invalid body -- including, since issue #3140, a
 * segment that is not an object, an `operations` that is not an array, and an
 * operation whose `logicalId` / `resourceType` / `changeType` / `physicalId`
 * is not the string the executor keys on (see `refuseMalformedOperation`).
 */
export function parseRollbackJournal(bodyString: string, stackName: string): RollbackJournal {
  // The ASCII allowlist, and the same reasoning `S3StateBackend.parseStateBody`
  // records for its twin (issue #3003): `rollback-journal.json` is a sibling of
  // `state.json` in the same bucket, so anyone with `s3:PutObject` writes it,
  // and every value below is either an S3 key segment or a field of that
  // unchecked cast. A stack name has a known charset, so the allowlist is a
  // no-op on every legitimate input while removing the invisibles a denylist
  // leaves behind (issue #3064).
  const shownStack = safeJournalText(stackName);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyString);
  } catch (err) {
    // V8's `SyntaxError` quotes a window of the offending input, and the
    // journal's `previousState` / `attemptedProperties` carry resource
    // properties, so the message names only the failure's offset and size
    // (issue #5247; `describeJsonParseFailure` owns the rule). V8's full text
    // goes to `debug` only, through the same ASCII allowlist as every other
    // body-derived value here (issue #3003: an unsanitized newline forges a
    // line). No `cause` is attached, so no `Caused by:` line can print it.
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
    // NOT `String(v)` first. `String()` is not total on a JSON-derived value:
    // an object whose `toString` is not callable -- `{"toString": null}`,
    // which `JSON.parse` produces from a hand-edited journal -- makes it throw,
    // and the REFUSAL would then throw a raw `TypeError` instead (issue #2947).
    // `displaySafe` absorbs that. `null` AND `undefined` are mapped to their
    // words FIRST, because `displaySafe` renders both empty and the refusal
    // would then say `UNRENDERABLE` instead of the one precise word it has --
    // and unlike `parseStateBody`'s version arm, whose guard excludes
    // `undefined` before it renders, THIS guard lets a missing field through,
    // so the missing case has to be named here or it reads as unrenderable.
    // A version that is entirely invisibles still falls to `UNRENDERABLE`,
    // which is what keeps that slot from reading as absent. The
    // `String(v)`-first spelling this used to share with `parseStateBody` is
    // the one #3067 removed from it.
    const raw: unknown = j.journalVersion;
    const shown = safeJournalText(raw === null ? 'null' : raw === undefined ? 'undefined' : raw);
    throw new Error(
      `Rollback journal for '${shownStack}' has an invalid 'journalVersion' (${shown}).`
    );
  }
  if (j.journalVersion > ROLLBACK_JOURNAL_VERSION) {
    throw new UnknownRollbackJournalVersionError(j.journalVersion, stackName);
  }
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
    // go-to-k/cdkd#4402: read as a set of logical ids; a malformed one would
    // silently supersede nothing, so it is refused like the fields above.
    if (
      seg['supersededLogicalIds'] !== undefined &&
      (!Array.isArray(seg['supersededLogicalIds']) ||
        !seg['supersededLogicalIds'].every((id: unknown) => typeof id === 'string'))
    ) {
      refuseMalformed(
        shownStack,
        `segments[${s}].supersededLogicalIds must be an array of strings when present.`
      );
    }
    // go-to-k/cdkd#7746: a malformed map would move a reader onto a wrong id.
    const moves = seg['restoredMoves'];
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
        `segments[${s}].restoredMoves must map logical ids to {from: to} string maps when present.`
      );
    }
    // go-to-k/cdkd#4523: a malformed mark would leave nothing alone, and the
    // replay would delete what was imported, so it is refused like the above.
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
    // Issue #3754: `runId` is what a nested revert SELECTS segments by, so a
    // non-string is refused rather than left to never match (which would read
    // as "no segment for this run" and fail the parent's revert with the
    // wrong reason). `previousOutputs.outputs` is written into the child's
    // `state.json` by the replay, so it must be an object.
    if (seg['runId'] !== undefined && typeof seg['runId'] !== 'string') {
      refuseMalformed(
        shownStack,
        `segments[${s}].runId must be a string when present (got ${kind(seg['runId'])}).`
      );
    }
    // Issue #4018: this flag picks the physical NAME a re-create asks AWS for,
    // so a non-boolean (a truthy `"false"`) is refused rather than coerced.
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
        // Each entry is written back into the child's state.json and read for
        // its `sourceRegion` by the replay's region refusal.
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
    // go-to-k/cdkd#6314: both are written into a child's state.json.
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

/**
 * go-to-k/cdkd#7746: a `restoredMoves` key: non-empty, and never `__proto__`
 * (the slot `JSON.parse` would set on a plain object). `constructor` and
 * `prototype` are ids cdkd may write, and the merge reads them through Maps.
 */
function safeMoveKey(key: string): boolean {
  return key !== '' && key !== '__proto__';
}
