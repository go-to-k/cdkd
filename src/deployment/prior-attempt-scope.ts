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

/**
 * Whether the journal shows that the leftovers of a nested stack are its row's own. A failed CREATE
 * that names the child was journaled together with a state row, so a row missing since then was
 * removed by a command. Only a cdkd before #9540 journaled one with no id.
 */
export function journalOwnsNestedChild(
  journal: RollbackJournal | null,
  logicalId: string
): boolean {
  const last = unsupersededFailedOps(journal, logicalId, 'AWS::CloudFormation::Stack')
    .filter((op) => op.changeType === 'CREATE')
    .at(-1);
  return last !== undefined && (!last.physicalId || last.physicalIdRecoveredFromError === true);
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
  /** `replaced`: a later write took the place of one already counted. */
  event: 'recorded' | 'written' | 'replaced' | 'popped'
): void {
  const probe = childJournalProbe.getStore();
  if (probe?.stackName !== stackName) return;
  if (event === 'popped') {
    probe.popped = true;
    probe.segments -= 1;
    return;
  }
  if (event === 'replaced') {
    probe.segments -= 1;
    return;
  }
  probe.recorded = true;
  if (event === 'written') probe.segments += 1;
}

const STACK_BOUNDARY = Symbol.for('cdkd.nestedStackBoundary');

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
