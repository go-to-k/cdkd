import {
  leafReadsSecret,
  regeneratedSecretAddresses,
  revertRegeneratesSecret,
} from '../regenerated-secrets.js';
import { idHidesMintedId } from '../../physical-id-classes.js';
import { isCustomResourceType } from '../../../provisioning/custom-resource-secure-references.js';
import type { ResourceState } from '../../../types/state.js';
import { effectiveDeletionPolicy } from '../../../provisioning/final-snapshot.js';
import {
  type CompletedOperation,
  type RollbackExecutorContext,
  type FailedOperation,
  type FailedOpActionKind,
  type FailedOpPlanItem,
} from '../types.js';
import { effectiveProvisionedBy, shownLogicalId } from '../messages.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  mintedRecordDiffers,
  recordHidesItsId,
  recordHoldsId,
  RESOURCE_IDENTITY_TIMEOUT_MS,
  sameResourceId,
} from '../orphan-identity.js';
import type { ResourceIdentityVerdict } from '../../../types/resource.js';
import { deepEqual, isReplacementOp, isTypeChangeOp } from './classify.js';
import { isHeldCopy, withMovedDependencyValues, type RevisionMoves } from '../revision-readers.js';
import { seedsDeleteFirstGuard } from './delete-first.js';
import { withGuardReadRetry } from '../../guard-read-retry.js';
import { recreatedUnderOwnId } from '../recreate-stamp.js';

export function failedCreateRecordedNoPhysicalId(op: FailedOperation): boolean {
  return op.changeType === 'CREATE' && !op.physicalId;
}

/**
 * An UPDATE that deleted and created nothing has nothing to revert. Older journals lack the
 * attempted bag even on partial applies and misread as this.
 */
export function appliedNothing(op: FailedOperation): boolean {
  return (
    op.changeType === 'UPDATE' &&
    op.attemptedProperties === undefined &&
    op.replacementOrphaned === undefined &&
    op.oldDeletedBeforeCreate !== true &&
    op.physicalIdRecoveredFromError !== true &&
    op.pendingCloudControlRequest === undefined &&
    op.nameGeneration === undefined
  );
}

export function classifyFailedOp(
  op: FailedOperation,
  stateResources: Record<string, ResourceState>,
  siblings: readonly FailedOperation[] = [],
  moves?: RevisionMoves
): FailedOpActionKind {
  if (op.changeType === 'DELETE') {
    return 'skip-failed-noop';
  }
  const current = stateResources[op.logicalId];
  // A copy a newer segment left in the record is no failed op's own (#9446).
  if (
    current !== undefined &&
    moves !== undefined &&
    isHeldCopy(moves, op.logicalId, current.physicalId)
  ) {
    return 'skip-failed-mismatch';
  }
  if (op.changeType === 'CREATE') {
    // Falsy check on purpose: an empty physical id must never reach a delete or snapshot
    // identifier.
    if (failedCreateRecordedNoPhysicalId(op) || !op.physicalId) return 'skip-failed-unknown';
    // Proven orphan never in state: any record holding its logical or physical id belongs to a
    // later op; never delete over it.
    if (op.physicalIdRecoveredFromError === false) return 'skip-failed-superseded';
    if (op.physicalIdRecoveredFromError === true) {
      if (current) {
        if (
          current.physicalId === op.physicalId ||
          (current.resourceType === op.resourceType &&
            typeof current.physicalId === 'string' &&
            sameResourceId(op.resourceType, current.physicalId, op.physicalId))
        ) {
          return 'skip-failed-noop';
        }
        if (!isReplacedRecord(op, current) && !isProvenDistinctRecord(op, current)) {
          return 'skip-failed-mismatch';
        }
      }
      // Another custom resource's id names nothing of this one's: its handler gets its own Delete.
      if (
        !isCustomResourceType(op.resourceType) &&
        stateHoldsPhysicalId(stateResources, op.resourceType, op.physicalId)
      ) {
        return 'skip-failed-noop';
      }
      const orphanPolicy = effectiveDeletionPolicy(
        op.resourceType,
        op.deletionPolicy,
        op.attemptedProperties
      );
      if (orphanPolicy === 'Retain') return 'orphan-failed-create-retain';
      if (Object.values(stateResources).some((r) => recordHidesItsId(r, op.resourceType))) {
        return 'skip-failed-mismatch';
      }
      if (orphanPolicy === 'Snapshot') return 'delete-failed-create-with-final-snapshot';
      return 'delete-failed-create';
    }
    if (!current) return 'skip-failed-noop';
    if (current.physicalId !== op.physicalId) return 'skip-failed-mismatch';
    // DeletionPolicy applies to a failed CREATE's rollback delete too; RetainExceptOnCreate still
    // deletes here.
    const policy = effectiveDeletionPolicy(
      current.resourceType,
      current.deletionPolicy,
      current.properties
    );
    if (policy === 'Retain') return 'orphan-failed-create-retain';
    if (policy === 'Snapshot') return 'delete-failed-create-with-final-snapshot';
    return 'delete-failed-create';
  }
  if (!current || !op.previousState) return 'skip-failed-absent';
  if (op.resourceType === 'AWS::CloudFormation::Stack' && appliedNothing(op)) {
    return 'skip-failed-noop';
  }
  if (recreatesDeletedOld(op)) {
    if (recreatedUnderOwnId(op, current)) return 'skip-failed-noop';
    if (current.physicalId === op.physicalId) return 'recreate-failed-replaced-deleted';
    // Record moved off the old copy: never force-revert (would update the live copy and record the
    // deleted id over it).
    return isRecreatedOldCopy(op, current, moves) ? 'skip-failed-noop' : 'skip-failed-mismatch';
  }
  if (recreatedOwnRemoval(op, current, moves)) return 'skip-failed-noop';
  // A failed replacement applied nothing to the old record: never force-revert it.
  if (op.replacementOrphaned !== undefined || replacementNeverSwapped(op, siblings)) {
    return current.physicalId === op.physicalId &&
      (op.replacementOrphaned === 'delete-first' || replacedResourceDeleted(op, siblings))
      ? 'skip-failed-replaced-deleted'
      : 'skip-failed-noop';
  }
  // A Type change is a replacement: an in-place update() would send the new type's update to the
  // old resource.
  if (isTypeChangeOp(op)) return 'skip-failed-type-change';
  return 'revert-failed-update';
}

function isRecreatedOldCopy(
  op: FailedOperation,
  record: ResourceState,
  moves: RevisionMoves | undefined
): boolean {
  const prev = op.previousState!;
  if (record.resourceType !== prev.resourceType) return false;
  if (deepEqual(record.properties, prev.properties)) return true;
  return (
    moves !== undefined &&
    deepEqual(record.properties, withMovedDependencyValues(prev, prev.properties, moves))
  );
}

/** A provider's own delete-first update whose removed resource a rollback re-created under a new id. */
export function recreatedOwnRemoval(
  op: FailedOperation,
  record: ResourceState | undefined,
  moves: RevisionMoves | undefined
): boolean {
  return (
    op.changeType === 'UPDATE' &&
    op.replacementAttempt === 'old-delete-sent' &&
    op.oldDeletedBeforeCreate !== true &&
    op.previousState !== undefined &&
    record !== undefined &&
    record.physicalId !== op.physicalId &&
    isRecreatedOldCopy(op, record, moves)
  );
}

export function recreatesDeletedOld(op: FailedOperation): boolean {
  return (
    op.changeType === 'UPDATE' &&
    op.oldDeletedBeforeCreate === true &&
    op.previousState !== undefined
  );
}

export function recreateAwaitsCompletedReversal(
  op: FailedOperation,
  completedOps: readonly CompletedOperation[]
): boolean {
  if (!recreatesDeletedOld(op)) return false;
  const recorded = op.previousState!.dependencies;
  const deps = Array.isArray(recorded) ? recorded : [];
  const text = JSON.stringify(op.previousState!.properties ?? {});
  return completedOps.some(
    (c) =>
      c.logicalId !== op.logicalId &&
      ((deps.includes(c.logicalId) && isReplacementOp(c) && c.oldResourceRetained !== true) ||
        // Its restore generates the value the re-create must send.
        (revertRegeneratesSecret(c, {}) && leafReadsSecret(text, regeneratedSecretAddresses(c))))
  );
}

export function failedOpsAfterCompleted(
  failedOps: readonly FailedOperation[],
  completedOps: readonly CompletedOperation[]
): FailedOperation[] {
  return failedOps.filter((op) => recreateAwaitsCompletedReversal(op, completedOps));
}

export function heldFromSweep(
  deferred: readonly FailedOperation[],
  segmentFailedOps: readonly FailedOperation[],
  stateResources: Record<string, ResourceState>
): Set<string> {
  return new Set([
    ...deferred.map((op) => op.logicalId),
    ...segmentFailedOps
      .filter(
        (op) =>
          seedsDeleteFirstGuard(op) &&
          Object.hasOwn(stateResources, op.logicalId) &&
          stateResources[op.logicalId]?.physicalId === op.physicalId
      )
      .map((op) => op.logicalId),
  ]);
}

export function isReplacementOrphan(op: FailedOperation): boolean {
  return op.changeType === 'CREATE' && op.replacedPhysicalId !== undefined;
}

export function isReplacedRecord(op: FailedOperation, record: ResourceState | undefined): boolean {
  return (
    isReplacementOrphan(op) &&
    record !== undefined &&
    record.physicalId === op.replacedPhysicalId &&
    record.resourceType === op.replacedResourceType
  );
}

export function failedOpOwnRecord(
  op: FailedOperation,
  stateResources: Record<string, ResourceState>
): ResourceState | undefined {
  return recordUnderIdIsNotOwn(op, stateResources) ? undefined : stateResources[op.logicalId];
}

export function keptAccessKeyRecord(op: FailedOperation): ResourceState | undefined {
  if (op.resourceType !== 'AWS::IAM::AccessKey') return undefined;
  if (typeof op.physicalId !== 'string' || op.physicalId === '') return undefined;
  return {
    physicalId: op.physicalId,
    resourceType: op.resourceType,
    properties: {},
    ...(op.provisionedBy && { provisionedBy: op.provisionedBy }),
  };
}

/** Settle-time proof only; deliberately never journaled. */
const provenDistinctFrom = new WeakMap<
  FailedOperation,
  { physicalId: string; resourceType: string }
>();

export function markProvenDistinctFromRecord(op: FailedOperation, record: ResourceState): void {
  provenDistinctFrom.set(op, { physicalId: record.physicalId, resourceType: record.resourceType });
}

export function isProvenDistinctRecord(
  op: FailedOperation,
  record: ResourceState | undefined
): boolean {
  const verdict = provenDistinctFrom.get(op);
  return (
    verdict !== undefined &&
    record !== undefined &&
    record.physicalId === verdict.physicalId &&
    record.resourceType === verdict.resourceType
  );
}

export function recordUnderIdIsNotOwn(
  op: FailedOperation,
  stateResources: Record<string, ResourceState>
): boolean {
  return (
    isReplacementOrphan(op) ||
    isProvenDistinctRecord(
      op,
      Object.hasOwn(stateResources, op.logicalId) ? stateResources[op.logicalId] : undefined
    )
  );
}

export function replacementNeverSwapped(
  op: FailedOperation,
  siblings: readonly FailedOperation[]
): boolean {
  return siblings.some(
    (s) =>
      s !== op &&
      isReplacementOrphan(s) &&
      s.logicalId === op.logicalId &&
      s.replacedPhysicalId === op.physicalId
  );
}

function replacedResourceDeleted(
  op: FailedOperation,
  siblings: readonly FailedOperation[]
): boolean {
  return siblings.some(
    (s) =>
      s !== op &&
      isReplacementOrphan(s) &&
      s.logicalId === op.logicalId &&
      s.replacedPhysicalId === op.physicalId &&
      s.replacedResourceDeleted === true
  );
}

function stateHoldsPhysicalId(
  stateResources: Record<string, ResourceState>,
  resourceType: string,
  physicalId: string
): boolean {
  return Object.values(stateResources).some((r) => recordHoldsId(r, resourceType, physicalId));
}

/** A newer segment merely existing must not demote: a retry that collides on the name owns nothing. */
export function demoteSupersededOrphans(
  segments: ReadonlyArray<{
    operations?: ReadonlyArray<SupersedeCandidate> | undefined;
    failedOperations?: FailedOperation[] | undefined;
    supersededLogicalIds?: string[] | undefined;
  }>,
  orphans: ReadonlyArray<{ logicalId?: unknown; state?: Partial<ResourceState> | undefined }> = []
): number {
  let demoted = 0;
  segments.forEach((segment, s) => {
    for (const op of segment.failedOperations ?? []) {
      if (op.changeType !== 'CREATE' || op.physicalIdRecoveredFromError !== true) continue;
      const newer = segments.slice(s + 1);
      const superseded =
        newer.some(
          (t) =>
            (t.operations ?? []).some((o) => mayOwn(o, op, true)) ||
            (t.failedOperations ?? []).some((o) => mayOwn(o, op, false))
        ) ||
        segments.slice(s).some((t) => t.supersededLogicalIds?.includes(op.logicalId) === true) ||
        orphans.some(
          (o) =>
            o?.logicalId === op.logicalId ||
            (o?.state?.resourceType === op.resourceType &&
              !isCustomResourceType(op.resourceType) &&
              mayHoldSameId(op.resourceType, o.state?.physicalId, op.physicalId))
        );
      if (superseded) {
        op.physicalIdRecoveredFromError = false;
        demoted++;
      }
    }
  });
  return demoted;
}

type SupersedeCandidate = {
  logicalId?: string | undefined;
  changeType?: string | undefined;
  resourceType?: string | undefined;
  physicalId?: string | undefined;
  previousState?:
    | { physicalId?: string | undefined; resourceType?: string | undefined }
    | undefined;
};

function mayOwn(o: SupersedeCandidate, orphan: FailedOperation, completed: boolean): boolean {
  if (o?.resourceType !== orphan.resourceType) return false;
  if (isCustomResourceType(orphan.resourceType) && o.logicalId !== orphan.logicalId) return false;
  if (completed && o.changeType === 'CREATE') return true;
  if (mayHoldSameId(orphan.resourceType, o.physicalId, orphan.physicalId)) return true;
  return mayHoldSameId(orphan.resourceType, o.previousState?.physicalId, orphan.physicalId);
}

/** Only for a demotion: an id hiding which resource it names (a KMS alias) counts as the same. */
function mayHoldSameId(resourceType: string, held: unknown, orphanId: string | undefined): boolean {
  if (typeof held !== 'string' || typeof orphanId !== 'string') return held === orphanId;
  return idHidesMintedId(resourceType, held) || sameResourceId(resourceType, held, orphanId);
}

/**
 * The journal is the only record of this resource: every path must act on it before dropping the
 * entry.
 */
export function isJournaledOrphan(op: FailedOperation): boolean {
  return op.changeType === 'CREATE' && typeof op.physicalIdRecoveredFromError === 'boolean';
}

export function planFailedOps(
  failedOps: FailedOperation[],
  stateResources: Record<string, ResourceState>,
  moves?: RevisionMoves
): FailedOpPlanItem[] {
  return failedOps.map((op) => ({
    op,
    action: classifyFailedOp(op, stateResources, failedOps, moves),
    effectiveProvisionedBy: effectiveProvisionedBy(
      failedOpOwnRecord(op, stateResources),
      op.provisionedBy
    ),
  }));
}

const undecidedAtPreview = new WeakSet<FailedOperation>();

export async function recheckMismatchedFailedCreate(
  op: FailedOperation,
  action: FailedOpActionKind,
  stateResources: Record<string, ResourceState>,
  siblings: readonly FailedOperation[],
  ctx: Pick<RollbackExecutorContext, 'providerRegistry' | 'region'> &
    Partial<Pick<RollbackExecutorContext, 'logger'>>,
  timeoutMs: number = RESOURCE_IDENTITY_TIMEOUT_MS,
  preview = false
): Promise<FailedOpActionKind> {
  if (preview && action === 'skip-failed-mismatch') {
    // Remember every unproven preview skip, gated or not: the replay's record may pass a gate the
    // preview's copy did not.
    const rechecked = await recheckMismatchedFailedCreate(
      op,
      action,
      stateResources,
      siblings,
      ctx,
      timeoutMs
    );
    if (rechecked === action) undecidedAtPreview.add(op);
    return rechecked;
  }
  if (
    action !== 'skip-failed-mismatch' ||
    op.changeType !== 'CREATE' ||
    op.physicalIdRecoveredFromError !== true ||
    typeof op.physicalId !== 'string' ||
    op.physicalId === ''
  ) {
    return action;
  }
  const record = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  if (
    record === undefined ||
    record.resourceType !== op.resourceType ||
    typeof record.physicalId !== 'string' ||
    record.physicalId === ''
  ) {
    return action;
  }
  if (undecidedAtPreview.has(op)) return action;
  const journaledId = op.physicalId;
  const done = new AbortController();
  const ask = async (): Promise<ResourceIdentityVerdict> => {
    try {
      const { provider } = ctx.providerRegistry.getProviderFor({
        resourceType: op.resourceType,
        provisionedBy: op.provisionedBy,
      });
      if (typeof provider.isSameResource !== 'function') {
        return mintedRecordDiffers(op, record) ? 'different' : 'unknown';
      }
      const same = provider.isSameResource.bind(provider);
      return await withGuardReadRetry(
        () =>
          same(
            journaledId,
            {
              physicalId: record.physicalId,
              ...(record.provisionedBy !== undefined && { provisionedBy: record.provisionedBy }),
            },
            op.resourceType,
            { expectedRegion: ctx.region }
          ),
        op.resourceType,
        { signal: done.signal, silent: true }
      );
    } catch (error) {
      ctx.logger?.debug(
        safeMsg`Re-check of the kept orphan ${shownLogicalId(op.logicalId)} failed (${error instanceof Error ? error.name : typeof error}); keeping the skip`
      );
      return 'unknown';
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<ResourceIdentityVerdict>((resolve) => {
    timer = setTimeout(() => resolve('unknown'), timeoutMs);
  });
  let verdict: ResourceIdentityVerdict;
  try {
    verdict = await Promise.race([ask(), timedOut]);
  } finally {
    done.abort();
    clearTimeout(timer);
  }
  if (verdict !== 'different') {
    return action;
  }
  markProvenDistinctFromRecord(op, record);
  return classifyFailedOp(op, stateResources, siblings);
}

export async function recheckFailedPlan(
  plan: FailedOpPlanItem[],
  stateResources: Record<string, ResourceState>,
  ctx: Pick<RollbackExecutorContext, 'providerRegistry' | 'region'> &
    Partial<Pick<RollbackExecutorContext, 'logger'>>,
  timeoutMs: number = RESOURCE_IDENTITY_TIMEOUT_MS
): Promise<FailedOpPlanItem[]> {
  const failedOps = plan.map((item) => item.op);
  const out: FailedOpPlanItem[] = [];
  for (const item of plan) {
    const action = await recheckMismatchedFailedCreate(
      item.op,
      item.action,
      stateResources,
      failedOps,
      ctx,
      timeoutMs,
      true
    );
    out.push(
      action === item.action
        ? item
        : {
            ...item,
            action,
            effectiveProvisionedBy: effectiveProvisionedBy(
              failedOpOwnRecord(item.op, stateResources),
              item.op.provisionedBy
            ),
          }
    );
  }
  return out;
}
