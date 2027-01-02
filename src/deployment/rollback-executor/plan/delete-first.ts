import type { CompletedOperation, FailedOperation, FailedOpReplayResult } from '../types.js';
import { movedIdLeftForCleanup } from './classify.js';

/**
 * No delete-first if old properties name a resource another op removed: a failed re-create would
 * lose the new one. Never journaled.
 */
const deleteFirstBlockedBy = new WeakMap<CompletedOperation, DeleteFirstBlocker>();

export interface DeleteFirstBlocker {
  logicalId: string;
  physicalId: string;
  /**
   * Set when every old copy the op names may still exist: the ops that replaced them. AWS showing
   * all of them lifts the block.
   */
  maySurvive?: readonly CompletedOperation[];
}

/**
 * Needles are identities only: a missed match can lose a resource, a false block can stop a
 * reversal completing.
 */
export function markDeleteFirstBlocked(
  operations: readonly CompletedOperation[],
  failedOperations: readonly FailedOperation[] = []
): void {
  for (const [op, hit] of deleteFirstBlockers(operations, failedOperations)) {
    deleteFirstBlockedBy.set(op, hit);
  }
}

/** The plan's read of the same blockers: its own map, so the run's marks stay the run's. */
export function deleteFirstBlockers(
  operations: readonly CompletedOperation[],
  failedOperations: readonly FailedOperation[] = []
): Map<CompletedOperation, DeleteFirstBlocker> {
  const blocked = new Map<CompletedOperation, DeleteFirstBlocker>();
  const gone: Array<{
    logicalId: string;
    physicalId: string;
    needles: string[];
    survivor: CompletedOperation | undefined;
  }> = [];
  const add = (
    logicalId: string,
    physicalId: unknown,
    attributes: Record<string, unknown> | undefined,
    survivor?: CompletedOperation
  ): void => {
    if (typeof physicalId !== 'string' || physicalId === '') return;
    gone.push({
      logicalId,
      physicalId,
      needles: [physicalId, ...identityAttributeValues(physicalId, attributes)],
      survivor,
    });
  };
  for (const f of failedOperations) {
    if (seedsDeleteFirstGuard(f)) {
      add(f.logicalId, f.previousState?.physicalId, f.previousState?.attributes);
    } else if (f.changeType === 'CREATE' && f.replacedResourceDeleted === true) {
      add(f.logicalId, f.replacedPhysicalId, undefined);
    }
  }
  for (const op of operations) {
    const prev = op.previousState?.physicalId;
    if (typeof prev !== 'string' || prev === '') continue;
    const replacedAway =
      op.changeType === 'DELETE' ||
      (op.changeType === 'UPDATE' &&
        op.physicalId !== prev &&
        op.wasReplaced !== false &&
        op.oldResourceRetained !== true &&
        !movedIdLeftForCleanup(op));
    if (replacedAway) {
      const whole = op.oldResourceMaySurvive === 'deferred' || op.oldResourceMaySurvive === 'kept';
      add(op.logicalId, prev, op.previousState?.attributes, whole ? op : undefined);
    }
  }
  if (gone.length === 0) return blocked;
  for (const op of operations) {
    if (op.oldDeletedBeforeCreate !== true) continue;
    const props = op.previousState?.properties;
    if (props === undefined) continue;
    const hits = gone.filter(
      (g) =>
        g.logicalId !== op.logicalId &&
        someStringLeaf(props, (leaf) => g.needles.some((n) => namesResource(leaf, n)))
    );
    const hit = hits.find((g) => g.survivor === undefined) ?? hits[0];
    if (hit === undefined) continue;
    blocked.set(op, {
      logicalId: hit.logicalId,
      physicalId: hit.physicalId,
      ...(hit.survivor !== undefined && { maySurvive: hits.map((g) => g.survivor!) }),
    });
  }
  return blocked;
}

function identityAttributeValues(
  physicalId: string,
  attributes: Record<string, unknown> | undefined
): string[] {
  if (attributes === null || typeof attributes !== 'object') return [];
  const idSegments = new Set(physicalId.split(/[:/|]/).filter((t) => t !== ''));
  const out: string[] = [];
  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value !== 'string' || value === '' || value === physicalId) continue;
    const arnTail = value.startsWith('arn:') ? value.split(/[:/]/).at(-1) : undefined;
    if (
      (physicalId.length >= 8 && value.includes(physicalId)) ||
      (arnTail !== undefined && arnTail !== '' && idSegments.has(arnTail)) ||
      key === 'DNSName'
    ) {
      out.push(value);
    }
  }
  return out;
}

function namesResource(leaf: string, needle: string): boolean {
  return (
    leaf === needle ||
    leaf.split(/[:/]/).includes(needle) ||
    (needle.includes('/') && (leaf.includes(`:${needle}:`) || leaf.endsWith(`:${needle}`))) ||
    (needle.length >= 16 && leaf.includes(needle))
  );
}

/**
 * `cdkd rollback` must keep these ops journaled while completed ops remain, so a re-run still sees
 * them.
 */
export function seedsDeleteFirstGuard(op: FailedOperation): boolean {
  return (
    op.changeType === 'UPDATE' &&
    (op.oldDeletedBeforeCreate === true || op.replacementOrphaned === 'delete-first')
  );
}

/** A handled op that must stay journaled: a re-run still needs it. */
export function keptAfterHandled(
  op: FailedOperation,
  result: FailedOpReplayResult,
  completedOpsRemain: boolean
): boolean {
  if (result.remainingFailedOps.includes(op)) return false;
  if ((result.settleAwaits ?? []).includes(op)) return true;
  return (
    seedsDeleteFirstGuard(op) &&
    (completedOpsRemain || (result.movedUpstreams ?? []).includes(op.logicalId))
  );
}

export function deleteFirstBlocker(op: CompletedOperation): DeleteFirstBlocker | undefined {
  return deleteFirstBlockedBy.get(op);
}

function someStringLeaf(value: unknown, test: (leaf: string) => boolean, depth = 0): boolean {
  if (typeof value === 'string') return test(value);
  if (depth > 64 || value === null || typeof value !== 'object') return false;
  const children = Array.isArray(value) ? value : Object.values(value);
  return children.some((child) => someStringLeaf(child, test, depth + 1));
}
