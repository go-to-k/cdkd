import { AsyncLocalStorage } from 'node:async_hooks';
import type { RollbackJournal, RollbackJournalSegment } from '../types/rollback-journal.js';

type FailedOperation = NonNullable<RollbackJournalSegment['failedOperations']>[number];

/**
 * Evidence that THIS stack attempted a resource before the current operation
 * (go-to-k/cdkd#4355): the property bags its rollback journal recorded for the
 * logical id, from a deploy that failed or was interrupted.
 *
 * Read by a provider whose create API cannot tell "already exists" from "is
 * yours". `AWS::EC2::SecurityGroupIngress`, whose
 * `InvalidPermission.Duplicate` says the same thing for a rule an interrupted
 * run of this stack left behind and for an identical rule another owner added.
 * Adopting the second records it as this stack's, and `cdkd destroy` then
 * revokes it. The provider adopts only a rule matching one of these bags.
 * `AWS::ApiGateway::Method` (go-to-k/cdkd#5294) DELETES the method it meets,
 * so it reads the narrower `provenOrphanIds` instead: a bag is also left by a
 * create another owner's method refused.
 *
 * WHY AN ASYNC-LOCAL STORE rather than a `CreateContext` field: one provider
 * reads it, and only on its duplicate arm, so the journal is read lazily there
 * and never on an ordinary create (`resource-secrets-scope.ts` records the same
 * trade for its one reader).
 *
 * The state record is deliberately not a source. The diff emits a CREATE only
 * for a logical id the state lacks. On a replacement the record is the OLD
 * rule: a different rule from the one being created (create-first), or one the
 * provider has just revoked (`updateSecurityGroupIngress`). A create whose rule
 * state already records never reaches the provider.
 */
export interface PriorAttemptLookup {
  /** The logical id the evidence describes. A reader for another id gets none. */
  readonly logicalId: string;
  /**
   * The bags, read when called. Throws when the journal cannot be read; a
   * reader must treat that as "no evidence", never as "attempted".
   */
  readonly attempts: () => Promise<ReadonlyArray<Record<string, unknown>>>;
  /**
   * The physical ids an earlier failed CREATE of this resource PROVED it left
   * behind ({@link provenOrphanIdsInJournal}), read when called; throws like
   * {@link attempts}. Absent where the binder supplies none: no evidence.
   */
  readonly provenOrphanIds?: () => Promise<readonly string[]>;
  /**
   * Record that an attempt of this resource's write, in THIS dispatch, may
   * have reached AWS (an ambiguous failure the engine's retry then repeats).
   * Shared by every retry of the dispatch, since the scope is bound around
   * them all.
   */
  readonly notePossiblyLanded: () => void;
  /** Whether {@link notePossiblyLanded} was called in this dispatch. */
  readonly possiblyLanded: () => boolean;
}

const priorAttemptStore = new AsyncLocalStorage<PriorAttemptLookup>();

/** Bound by the deploy engine around one resource's CREATE / UPDATE dispatch. */
export function withPriorAttempts<T>(lookup: PriorAttemptLookup, fn: () => T): T {
  return priorAttemptStore.run(lookup, fn);
}

/**
 * A lookup over `attempts` with its own possibly-landed flag, for the one
 * dispatch it is bound around.
 */
export function priorAttemptLookup(
  logicalId: string,
  attempts: () => Promise<ReadonlyArray<Record<string, unknown>>>,
  provenOrphanIds?: () => Promise<readonly string[]>
): PriorAttemptLookup {
  let landed = false;
  return {
    logicalId,
    attempts,
    ...(provenOrphanIds !== undefined && { provenOrphanIds }),
    notePossiblyLanded: () => {
      landed = true;
    },
    possiblyLanded: () => landed,
  };
}

/**
 * The bound lookup for `logicalId`, or `undefined` when none is bound for it
 * (a caller outside a deploy, such as `cdkd drift --revert`).
 */
export function getPriorAttempts(logicalId: string): PriorAttemptLookup | undefined {
  const bound = priorAttemptStore.getStore();
  return bound?.logicalId === logicalId ? bound : undefined;
}

/**
 * The attempted bags of FAILED CREATE / UPDATE ops `journal` holds for
 * `logicalId` as `resourceType` that no later op superseded — the writes this
 * stack made and never recorded (go-to-k/cdkd#4355, #4402).
 *
 * Only a FAILED op is evidence. A completed op's resource was recorded in
 * state by the failed deploy's own partial save, so a later CREATE of that
 * logical id means the record is gone — the resource was reverted by a
 * rollback, deleted by a (possibly partial) `cdkd destroy`, or superseded — and
 * its bag would name a resource that no longer exists, adopting whoever
 * re-added an identical one. A segment can keep such ops after its rollback
 * already reverted them (an automatic rollback whose segment pop failed, a
 * `cdkd rollback` with a per-op failure, an unsettled `nested-pending-parent`
 * segment), and a partial destroy leaves the whole journal. The cost is
 * fail-safe: a leftover this stack's state no longer records — a deploy whose
 * partial save ALSO failed, or a `DeletionPolicy: Retain` resource a rollback
 * orphaned — is refused, with the revoke command.
 *
 * Walked in journal order (segments oldest first, each segment's completed
 * ops, then its failed ops). ANY completed op of the logical id — a CREATE,
 * UPDATE or DELETE of whatever type — supersedes the failed attempts before
 * it: the resource was then recorded, replaced or deleted. A failed CREATE
 * that carries a physical id was recorded in state too, and a failed DELETE
 * left the resource in place; neither is evidence. A segment's
 * `supersededLogicalIds` (left by the removal of a newer segment that
 * superseded it) clears the attempts up to its end.
 */
export function priorAttemptsInJournal(
  journal: RollbackJournal | null,
  logicalId: string,
  resourceType: string
): Array<Record<string, unknown>> {
  const bags: Array<Record<string, unknown>> = [];
  for (const op of unsupersededFailedOps(journal, logicalId, resourceType)) {
    if (op.changeType === 'DELETE' || !isBag(op.attemptedProperties)) continue;
    // go-to-k/cdkd#4690: a replacement UPDATE whose new resource was made is
    // journaled beside that orphan, which carries the same bag as its own
    // evidence; `cdkd rollback` keeps this UPDATE after settling the orphan
    // (for its delete-first guard), and its bag must not outlive the orphan.
    if (op.changeType === 'UPDATE' && op.replacementOrphaned !== undefined) continue;
    if (recordedAsNewResource(op)) continue;
    bags.push(op.attemptedProperties);
  }
  return bags;
}

/**
 * The physical ids of failed CREATE ops of `logicalId` as `resourceType` whose
 * provider PROVED its create call made the resource before the failure
 * (`physicalIdRecoveredFromError`, go-to-k/cdkd#1710), with the same supersede
 * walk as {@link priorAttemptsInJournal} (go-to-k/cdkd#5294).
 *
 * Narrower than the bags: a bag is any unrefused failed attempt, which can be
 * a create AWS refused because another owner's resource already held the
 * name, or one whose own cleanup deleted what it made. Only these ids say the
 * resource was left behind by this stack.
 */
export function provenOrphanIdsInJournal(
  journal: RollbackJournal | null,
  logicalId: string,
  resourceType: string
): string[] {
  const ids: string[] = [];
  for (const op of unsupersededFailedOps(journal, logicalId, resourceType)) {
    if (op.changeType !== 'CREATE' || op.physicalIdRecoveredFromError !== true) continue;
    if (typeof op.physicalId === 'string' && op.physicalId !== '') ids.push(op.physicalId);
  }
  return ids;
}

/** The failed ops of the id and type that no later completed op superseded. */
function unsupersededFailedOps(
  journal: RollbackJournal | null,
  logicalId: string,
  resourceType: string
): FailedOperation[] {
  let ops: FailedOperation[] = [];
  for (const segment of journal?.segments ?? []) {
    if (segment.operations.some((op) => op.logicalId === logicalId)) ops = [];
    for (const op of segment.failedOperations ?? []) {
      if (op.logicalId === logicalId && op.resourceType === resourceType) ops.push(op);
    }
    // A newer segment that superseded these attempts was removed after its
    // revert; the backend left its ids here (`supersededLogicalIds`).
    if (segment.supersededLogicalIds?.includes(logicalId)) ops = [];
  }
  return ops;
}

/**
 * A failed op whose own resource state already records: a CREATE that carries
 * a physical id, or an UPDATE whose physical id is not its previous record's
 * (the replacement was recorded as a new resource). Destroy or a rollback can
 * remove that resource, so its bag is not an unrecorded attempt. Except a
 * CREATE whose id its provider proved after the failure
 * (`physicalIdRecoveredFromError`, go-to-k/cdkd#1710): no state record holds
 * that resource, so its bag stays evidence.
 */
function recordedAsNewResource(op: {
  changeType: string;
  physicalId?: string | undefined;
  physicalIdRecoveredFromError?: boolean | undefined;
  previousState?: { physicalId?: string } | undefined;
}): boolean {
  if (typeof op.physicalId !== 'string' || op.physicalId === '') return false;
  if (op.physicalIdRecoveredFromError === true) return false;
  if (op.changeType === 'CREATE') return true;
  const previous = op.previousState?.physicalId;
  return typeof previous === 'string' && previous !== op.physicalId;
}

function isBag(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const REFUSED_BEFORE_APPLYING = Symbol.for('cdkd.refusedBeforeApplying');
const MAX_CAUSE_DEPTH = 10;

/**
 * Mark a failed create / update whose ATTEMPTED properties are provably not
 * this stack's resource: a refusal because the resource they describe belongs
 * to someone else, or a write AWS definitely did not apply
 * (go-to-k/cdkd#4355). The deploy engine then journals the failed op without
 * its attempted properties, so it never becomes the evidence
 * {@link priorAttemptsInJournal} reads on the next deploy — which would adopt
 * the very resource it refused, or one added by hand after the rejection.
 * Mark only on proof: an unmarked failure keeps its bag.
 *
 * A non-extensible error is returned unmarked, as `markNonRetryable` does.
 */
export function markRefusedBeforeApplying<E extends Error>(error: E): E {
  if (!Object.isExtensible(error)) return error;
  Object.defineProperty(error, REFUSED_BEFORE_APPLYING, {
    value: true,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return error;
}

/** What a nested child's deploy did before it threw (go-to-k/cdkd#8256). */
interface ChildJournalProbe {
  stackName: string;
  /** An operation was recorded: completed, or failed and journaled. */
  recorded: boolean;
  /** This run's journal segments written, less those its clean rollback popped. */
  segments: number;
  popped: boolean;
}

const childJournalProbe = new AsyncLocalStorage<ChildJournalProbe>();

/**
 * go-to-k/cdkd#8256: run a nested child stack's deploy, answering, when it
 * throws, whether it left nothing its parent row can revert. That row's revert
 * replays only the child's journal segment for the run, so the answer is yes
 * when the child recorded no operation (a declined `--require-approval`
 * question, a parameter constraint, a plan refusal, a create refused before
 * applying), or when its own clean rollback restored everything and popped
 * its segment. Anything else (a failed final save after its operations, a
 * force-quit) may have applied. A grandchild notes its own probe.
 */
export async function withChildJournalProbe<T>(
  stackName: string,
  fn: () => Promise<T>
): Promise<{ result: T } | { error: unknown; leftNothing: boolean }> {
  const probe: ChildJournalProbe = { stackName, recorded: false, segments: 0, popped: false };
  try {
    return { result: await childJournalProbe.run(probe, fn) };
  } catch (error) {
    const leftNothing = !probe.recorded || (probe.popped && probe.segments <= 0);
    return { error, leftNothing };
  }
}

/**
 * Called where a deploy records a completed or failed operation (`recorded`),
 * before each journal segment write (`written`), and after a clean rollback
 * pops this attempt's segment (`popped`).
 */
export function noteChildProgress(
  stackName: string,
  event: 'recorded' | 'written' | 'popped'
): void {
  const probe = childJournalProbe.getStore();
  if (probe?.stackName !== stackName) return;
  if (event === 'popped') {
    probe.popped = true;
    probe.segments -= 1;
    return;
  }
  probe.recorded = true;
  if (event === 'written') probe.segments += 1;
}

const STACK_BOUNDARY = Symbol.for('cdkd.nestedStackBoundary');

/**
 * go-to-k/cdkd#8256: mark the error a nested child stack's deploy threw, as
 * its parent row's provider rethrows it, with whether the child left nothing
 * that row can revert ({@link withChildJournalProbe}). {@link isRefusedBeforeApplying}
 * reads that verdict and nothing past this link: no mark inside the child, one
 * on a row whose logical id equals the parent row's (`overrideLogicalId`)
 * included, speaks for the parent row.
 */
export function markStackBoundary<E>(error: E, childLeftNothing: boolean): E {
  if (!(error instanceof Error) || !Object.isExtensible(error)) return error;
  Object.defineProperty(error, STACK_BOUNDARY, {
    value: childLeftNothing ? 'refused' : 'applied',
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return error;
}

/**
 * True when the error, or a link of its bounded `.cause` chain, is marked —
 * walking only links that belong to `logicalId`. The walk stops at the first
 * link naming ANOTHER logical id (a nested stack's child resource, wrapped by
 * the parent `AWS::CloudFormation::Stack` row's error): a child's refusal says
 * nothing about the parent row's own attempted properties. A
 * {@link markStackBoundary} link answers for the child stack as a whole.
 */
export function isRefusedBeforeApplying(error: unknown, logicalId: string): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current != null; depth++) {
    if (typeof current === 'object' || typeof current === 'function') {
      // The child's error, whatever logical id it names: the verdict is the
      // stack's. Only a nested row's provider call sets it, on what it rethrows
      // for that row, and no row's error wraps another nested row's.
      const boundary = (current as Record<symbol, unknown>)[STACK_BOUNDARY];
      if (boundary !== undefined) return boundary === 'refused';
      const linkId = (current as { logicalId?: unknown }).logicalId;
      if (typeof linkId === 'string' && linkId !== logicalId) return false;
      if ((current as Record<symbol, unknown>)[REFUSED_BEFORE_APPLYING] === true) return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
