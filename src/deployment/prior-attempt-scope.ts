import { AsyncLocalStorage } from 'node:async_hooks';
import type { RollbackJournal, RollbackJournalSegment } from '../types/rollback-journal.js';

type FailedOperation = NonNullable<RollbackJournalSegment['failedOperations']>[number];

export interface PriorAttemptLookup {
  readonly logicalId: string;
  /** A throw means "no evidence", never "attempted". */
  readonly attempts: () => Promise<ReadonlyArray<Record<string, unknown>>>;
  readonly provenOrphanIds?: () => Promise<readonly string[]>;
  readonly notePossiblyLanded: () => void;
  readonly possiblyLanded: () => boolean;
}

const priorAttemptStore = new AsyncLocalStorage<PriorAttemptLookup>();

export function withPriorAttempts<T>(lookup: PriorAttemptLookup, fn: () => T): T {
  return priorAttemptStore.run(lookup, fn);
}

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

export function getPriorAttempts(logicalId: string): PriorAttemptLookup | undefined {
  const bound = priorAttemptStore.getStore();
  return bound?.logicalId === logicalId ? bound : undefined;
}

/**
 * Only unsuperseded FAILED ops are evidence: a completed op's bag may name a resource since
 * removed, adopting another owner's identical one.
 */
export function priorAttemptsInJournal(
  journal: RollbackJournal | null,
  logicalId: string,
  resourceType: string
): Array<Record<string, unknown>> {
  const bags: Array<Record<string, unknown>> = [];
  for (const op of unsupersededFailedOps(journal, logicalId, resourceType)) {
    if (op.changeType === 'DELETE' || !isBag(op.attemptedProperties)) continue;
    // Skip this UPDATE: its journaled orphan carries the same bag, and this op can outlive the
    // settled orphan.
    if (op.changeType === 'UPDATE' && op.replacementOrphaned !== undefined) continue;
    if (recordedAsNewResource(op)) continue;
    bags.push(op.attemptedProperties);
  }
  return bags;
}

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

/** A failed CREATE of the id that no later operation superseded: that run's leftovers are its own. */
export function hasFailedCreateInJournal(
  journal: RollbackJournal | null,
  logicalId: string,
  resourceType: string
): boolean {
  return unsupersededFailedOps(journal, logicalId, resourceType).some(
    (op) => op.changeType === 'CREATE'
  );
}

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
    if (segment.supersededLogicalIds?.includes(logicalId)) ops = [];
  }
  return ops;
}

/**
 * A CREATE id proved only after the failure (physicalIdRecoveredFromError) is in no state record,
 * so it stays evidence.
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
 * Mark only on proof that the resource is not ours or AWS did not apply the write; the next deploy
 * may adopt what an unmarked bag describes.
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

/**
 * Whether AWS answered the update with a refusal. A provider may have sent an earlier request of the
 * same update, so this only decides whether a secret has to be sent again.
 */
export function isRefusedByAws(error: unknown, logicalId: string): boolean {
  if (isRefusedBeforeApplying(error, logicalId)) return true;
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && isBag(current); depth++) {
    if ((current as Record<symbol, unknown>)[STACK_BOUNDARY] !== undefined) {
      return UPDATES_UNDONE in current;
    }
    const linkId = current['logicalId'];
    if (typeof linkId === 'string' && linkId !== logicalId) return false;
    const status = isBag(current['$metadata']) ? current['$metadata']['httpStatusCode'] : undefined;
    if (typeof status === 'number') {
      return status >= 400 && status < 500 && status !== 408 && status !== 429;
    }
    current = current['cause'];
  }
  return false;
}

interface ChildJournalProbe {
  stackName: string;
  recorded: boolean;
  segments: number;
  popped: boolean;
}

const childJournalProbe = new AsyncLocalStorage<ChildJournalProbe>();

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

/** The failures of a nested stack that put every update back, and whose refused ones changed nothing. */
const UPDATES_UNDONE = Symbol.for('cdkd.nestedStackUpdatesUndone');

/** Those whose nested stack still owes one of its resources a secret. */
const OWING = Symbol.for('cdkd.nestedStackOwing');

/** Whether the nested stack `error` comes from has to run again for a secret it owes. */
export function nestedStackOwes(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && isBag(current); depth++) {
    if ((current as Record<symbol, unknown>)[STACK_BOUNDARY] !== undefined)
      return OWING in current;
    current = current['cause'];
  }
  return false;
}

const STACK_BOUNDARY = Symbol.for('cdkd.nestedStackBoundary');

export function markStackBoundary<E>(
  error: E,
  childLeftNothing: boolean,
  left: { undone?: boolean; owing?: boolean } = {}
): E {
  if (!(error instanceof Error) || !Object.isExtensible(error)) return error;
  // Properties, since masking an error copies it.
  if (left.undone === true) Object.defineProperty(error, UPDATES_UNDONE, { value: true });
  if (left.owing === true) Object.defineProperty(error, OWING, { value: true });
  Object.defineProperty(error, STACK_BOUNDARY, {
    value: childLeftNothing ? 'refused' : 'applied',
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return error;
}

export function isRefusedBeforeApplying(error: unknown, logicalId: string): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current != null; depth++) {
    if (typeof current === 'object' || typeof current === 'function') {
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
