import { linkFroms } from '../recreated-copy-vouch.js';
import { physicalIdIsIdentity } from '../../recorded-identity-attributes.js';
import { maskedValueMoved } from './masked-value-moved.js';
import { mentionsMask } from '../../secret-redaction/recorded-secrecy.js';
import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import type { ResourceState } from '../../../types/state.js';
import { samePhysicalId } from '../../replacement-name-holder/name-keys.js';
import { sameStoredId, type RecordedId } from '../../../provisioning/stored-name.js';
import { equalIdNamesDifferentResources } from '../../type-change-guard.js';
import { effectiveDeletionPolicy } from '../../../provisioning/final-snapshot.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { displaySafe } from '../../../utils/display-safe.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { markNonRetryable } from '../../retryable-errors.js';
import {
  type OldTypeSources,
  nonEmptyString,
  NESTED_STACK_RESOURCE_TYPE,
  type CompletedOperation,
  type RollbackExecutorContext,
  type RollbackActionKind,
} from '../types.js';
import {
  refusalResourceType,
  orphanRemedy,
  ownRemedyError,
  refusalLogicalId,
  rollbackCannotAddress,
} from '../messages.js';
import { hasAddressablePhysicalId } from '../../../state/malformed-resources-bag.js';
import { unsettledPropertiesOf } from '../../../state/unsettled-properties.js';
import { withoutChildRecordMark } from '../../../state/nested-child-record.js';
import { isCustomResourceType } from '../../../provisioning/custom-resource-secure-references.js';

function journaledOldTypes(op: OldTypeSources): {
  stamped: string | undefined;
  recorded: string | undefined;
} {
  return {
    stamped: nonEmptyString(op.previousResourceType) ? op.previousResourceType : undefined,
    recorded: nonEmptyString(op.previousState?.resourceType)
      ? op.previousState.resourceType
      : undefined,
  };
}

export function resolveReplacementOldType(
  op: OldTypeSources
): { ok: true; oldType: string } | { ok: false; reason: string } {
  const { stamped, recorded } = journaledOldTypes(op);
  if (stamped !== undefined && recorded !== undefined && stamped !== recorded) {
    return {
      ok: false,
      reason:
        `the journal names two different types for the old resource ` +
        `(previousResourceType ${refusalResourceType(stamped)}, ` +
        `previousState.resourceType ${refusalResourceType(recorded)})`,
    };
  }
  const oldType = stamped ?? recorded;
  if (oldType === undefined) {
    return { ok: false, reason: "the journal does not record the old resource's type" };
  }
  if (
    oldType !== op.resourceType &&
    (oldType === NESTED_STACK_RESOURCE_TYPE || op.resourceType === NESTED_STACK_RESOURCE_TYPE)
  ) {
    return {
      ok: false,
      reason:
        `it is a Type change between ${refusalResourceType(oldType)} and ` +
        `${refusalResourceType(op.resourceType)}, and cdkd does ` +
        `not replace a nested stack with, or by, a single resource`,
    };
  }
  return { ok: true, oldType };
}

export function unroutableReplacementError(
  op: CompletedOperation,
  reason: string,
  remedyCtx: Pick<RollbackExecutorContext, 'nestedChildRevert' | 'nestedChildStack' | 'region'>
): Error {
  const remedy = orphanRemedy(op.logicalId, remedyCtx);
  return ownRemedyError(
    markNonRetryable(
      new CdkdError(
        `Cannot reverse the replacement of ${refusalLogicalId(op.logicalId)} ` +
          `(${refusalResourceType(op.resourceType)}): ` +
          `${reason}, so cdkd will not guess which provider re-creates the old resource. Nothing ` +
          `was changed. The journal is kept: fix forward with ${cdkdRemedy('cdkd deploy')}` +
          (remedy.offered
            ? `, or leave this resource as it is and let the rest of the rollback proceed by ` +
              `re-running with the command below.`
            : '.') +
          `${remedy.clause}${remedy.line}`,
        'ROLLBACK_REPLACEMENT_UNROUTABLE'
      )
    )
  );
}

/**
 * An older in-place update whose record a later attempt left on another copy: refused, so the
 * segment and every older one stay journaled and nothing acts on a state it did not write (#9435).
 */
export function staleUpdateError(
  op: CompletedOperation,
  recordedId: unknown,
  mask: (text: string) => string,
  remedyCtx: Pick<RollbackExecutorContext, 'nestedChildRevert' | 'nestedChildStack' | 'region'>
): Error {
  const remedy = orphanRemedy(op.logicalId, remedyCtx);
  return ownRemedyError(
    markNonRetryable(
      new CdkdError(
        `Cannot revert the in-place update of ${refusalLogicalId(op.logicalId)} ` +
          `(${refusalResourceType(op.resourceType)}): it updated ` +
          `${displaySafe(mask(String(displayPhysicalId(op.resourceType, op.physicalId))))}, but the ` +
          `record now holds another copy, ` +
          `${displaySafe(mask(String(displayPhysicalId(op.resourceType, recordedId))))}, which a ` +
          `later attempt left, and ` +
          `nothing in this rollback run made that copy from it. Nothing was changed, and no older ` +
          `segment was replayed. ` +
          (remedyCtx.nestedChildRevert === true
            ? // A re-run refuses again; --orphan cannot reach an op inside a nested stack's revert.
              `Re-deploy the top-level stack to converge it; its success sets the journal aside. ` +
              `This op is reverted inside the revert of a nested stack for the rollback of its ` +
              `parent, where --orphan cannot reach it.`
            : `The journal is kept: ${cdkdRemedy('cdkd deploy')} re-converges the stack, and its ` +
              `success sets the journal aside` +
              (remedy.offered
                ? `; or leave this resource as it is and let the rest of the rollback proceed by ` +
                  `re-running with the command below.`
                : '.') +
              `${remedy.clause}${remedy.line}`),
        'ROLLBACK_UPDATE_RECORD_ELSEWHERE'
      )
    )
  );
}

export function isTypeChangeOp(op: OldTypeSources): boolean {
  const { stamped, recorded } = journaledOldTypes(op);
  return (
    (stamped !== undefined && stamped !== op.resourceType) ||
    (recorded !== undefined && recorded !== op.resourceType)
  );
}

export interface ReplayMoves {
  withMoves: (record: ResourceState) => Record<string, unknown>;
  /**
   * The copy a re-create of THIS run made from `physicalId` for `logicalId`: what ties another id
   * to an older op. Never a held or refused reversal's re-point move (#9435).
   */
  ownedTo?: (logicalId: string, physicalId: string) => string | undefined;
  /**
   * Whether `record`'s copy descends from `fromId` through re-creates of `logicalId` by reversals
   * that ran: this run's, or a journaled one whose identity the record carries. Never a
   * re-point move or equal properties.
   */
  recreatedFrom?: (logicalId: string, fromId: string, record: ResourceState) => boolean;
  /** Whether any link of `logicalId`, chaining or not, names `copyId` (the skip's warning). */
  linkNames?: (logicalId: string, fromId: string, copyId: string) => boolean;
  /** A copy only an earlier run's re-create made: no re-create of this run made it. */
  carriedCopy?: (logicalId: string, physicalId: string) => boolean;
  /** A copy a re-create of this run or an earlier one made. */
  recreatedCopy?: (logicalId: string, physicalId: string) => boolean;
  /** A copy a newer segment's op left in the record (`heldCopies`): no op's own, as ids recur. */
  heldCopy?: (logicalId: string, physicalId: string) => boolean;
  /** Record a re-create's own result, when it succeeds. */
  noteRecreated?: (
    stateResources: Record<string, ResourceState>,
    recreated: {
      logicalId: string;
      fromId: unknown;
      createdId: unknown;
      replacedId: unknown;
      identity?: string | undefined;
      replacedIdentity?: string | undefined;
    }
  ) => void;
  /** Record that this run's in-place revert left `from`'s copy on `to` (a moved or answered id). */
  noteOwned?: (logicalId: string, from: string, to: string) => void;
  /** Record an id this run orphaned under Retain: no re-create may claim it. */
  noteKnown?: (physicalId: string) => void;
}

const NO_MOVES: ReplayMoves = {
  withMoves: (record) => record.properties,
  ownedTo: () => undefined,
  recreatedFrom: () => false,
  heldCopy: () => false,
};

function recreatedNewCopy(
  op: CompletedOperation,
  current: ResourceState,
  moves: ReplayMoves,
  stateResources: Record<string, ResourceState>
): boolean {
  return (
    op.properties !== undefined &&
    typeof op.physicalId === 'string' &&
    moves.recreatedFrom?.(op.logicalId, op.physicalId, current) === true &&
    current.resourceType === op.resourceType &&
    deepEqual(
      moves.withMoves(current),
      moves.withMoves({ ...current, properties: op.properties })
    ) &&
    !heldByAnother(stateResources, op.logicalId, current)
  );
}

/**
 * Another row of the type records the copy's id: the id was reused (a handler answering it), and
 * acting on it would reach that row's resource.
 */
export function heldByAnother(
  stateResources: Record<string, ResourceState>,
  logicalId: string,
  current: Pick<ResourceState, 'physicalId' | 'resourceType'>
): boolean {
  return Object.entries(stateResources).some(
    ([id, other]) =>
      id !== logicalId &&
      other?.resourceType === current.resourceType &&
      samePhysicalId(current.resourceType, other.physicalId, current.physicalId)
  );
}

/**
 * Include the record's properties: a delete addressed through its parent (`RestApiId`) must name
 * the re-created parent.
 */
export function withRecreatedId(
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>,
  moves: ReplayMoves
): CompletedOperation {
  const current = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  if (
    op.changeType !== 'CREATE' ||
    !current ||
    !recreatedNewCopy(op, current, moves, stateResources)
  ) {
    return op;
  }
  const rewritten = { ...op, physicalId: current.physicalId, properties: current.properties };
  VOUCHED_REWRITES.add(rewritten);
  return rewritten;
}

/** A CREATE re-pointed at a copy `recreatedNewCopy` vouched for. */
const VOUCHED_REWRITES = new WeakSet<CompletedOperation>();

/**
 * A Type change can keep the physical id (e.g. log group, Lambda names) and is still a
 * replacement.
 */
export function isReplacementOp(op: CompletedOperation): boolean {
  if (movedIdLeftForCleanup(op)) return false;
  return (
    op.changeType === 'UPDATE' &&
    op.previousState?.physicalId !== undefined &&
    ((op.previousState.physicalId !== op.physicalId && op.wasReplaced !== false) ||
      sameIdRecreated(op) ||
      oldAndNewCopyDiffer(op))
  );
}

/** Whatever their physical ids say: the op's two copies are of two types, or under two parents. */
export function oldAndNewCopyDiffer(op: CompletedOperation): boolean {
  return (
    isTypeChangeOp(op) ||
    equalIdNamesDifferentResources({
      resourceType: op.resourceType,
      physicalId: op.physicalId,
      oldProperties: op.previousState?.properties,
      newProperties: op.properties,
      oldLayer: op.previousState?.provisionedBy,
      newLayer: op.provisionedBy,
    })
  );
}

function recordIsOldType(op: CompletedOperation, current: ResourceState): boolean {
  const oldTypes = journaledOldTypes(op);
  const oldTypeForCompare = isTypeChangeOp(op)
    ? (oldTypes.stamped ?? oldTypes.recorded)
    : undefined;
  return (
    oldTypeForCompare === undefined ||
    !nonEmptyString(current.resourceType) ||
    current.resourceType === oldTypeForCompare
  );
}

/** The replaced copy's id, under the type the journal gives it. */
export function oldCopyOf(op: CompletedOperation): RecordedId {
  const { stamped, recorded } = journaledOldTypes(op);
  return {
    resourceType: stamped ?? recorded ?? op.resourceType,
    physicalId: op.previousState?.physicalId,
  };
}

export function recordNamesOldCopy(op: CompletedOperation, current: ResourceState): boolean {
  const old = oldCopyOf(op);
  // A replacement can change only the case of a name: the new copy's own spelling is not the old one.
  const isNewSpelling =
    (current.resourceType ?? op.resourceType) === op.resourceType &&
    current.physicalId === op.physicalId &&
    current.physicalId !== old.physicalId &&
    !sameIdRecreated(op);
  return (
    !isNewSpelling &&
    sameStoredId(current, old) &&
    recordIsOldType(op, current) &&
    !equalIdNamesDifferentResources({
      resourceType: op.resourceType,
      physicalId: current.physicalId,
      oldProperties: op.previousState?.properties,
      newProperties: current.properties,
      oldLayer: op.previousState?.provisionedBy,
      newLayer: current.provisionedBy,
    })
  );
}

export function movedIdLeftForCleanup(op: CompletedOperation): boolean {
  return (
    op.changeType === 'UPDATE' &&
    op.oldPhysicalIdLeftForCleanup === true &&
    isCustomResourceType(op.resourceType) &&
    op.wasReplaced === true &&
    op.oldDeletedBeforeCreate !== true &&
    typeof op.physicalId === 'string' &&
    typeof op.previousState?.physicalId === 'string' &&
    op.previousState.physicalId !== op.physicalId &&
    !isTypeChangeOp(op)
  );
}

export function sameIdRecreated(op: CompletedOperation): boolean {
  return (
    op.oldDeletedBeforeCreate === true &&
    op.wasReplaced !== false &&
    op.physicalId !== undefined &&
    sameStoredId(oldCopyOf(op), op)
  );
}

/** Compare only keys the forward changed: a replayed create may add or fill other keys. */
function sameIdReversalDone(
  op: CompletedOperation,
  current: ResourceState
): boolean | 'undecidable' {
  const oldId = op.previousState!.physicalId;
  if (oldId !== op.physicalId && current.physicalId === oldId) return true;
  const before = op.previousState!.properties ?? {};
  const forward = op.properties;
  const now = current.properties ?? {};
  if (forward === undefined) return 'undecidable';
  const own = (bag: Record<string, unknown>, key: string) =>
    Object.hasOwn(bag, key) ? bag[key] : undefined;
  const changed = [...new Set([...Object.keys(before), ...Object.keys(forward)])].filter(
    (key) => !deepEqual(own(before, key), own(forward, key))
  );
  if (changed.length === 0) {
    return holdsRedactedLeaf(before) ? 'undecidable' : deepEqual(now, before);
  }
  return changed.every((key) => deepEqual(own(now, key), own(before, key)));
}

/** Only the mask hides a change; an unchanged `{{resolve:...}}` reference forces no replacement. */
function holdsRedactedLeaf(value: unknown): boolean {
  if (typeof value === 'string') {
    return mentionsMask(value);
  }
  if (value === null || typeof value !== 'object') return false;
  return Object.values(value).some(holdsRedactedLeaf);
}

export function sameIdReversalUndecidable(
  op: CompletedOperation,
  current: ResourceState | undefined
): boolean {
  return (
    sameIdRecreated(op) &&
    current !== undefined &&
    sameIdReversalDone(op, current) === 'undecidable'
  );
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return a === b;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao);
  if (ak.length !== Object.keys(bo).length) return false;
  for (const k of ak) {
    if (!Object.prototype.hasOwnProperty.call(bo, k)) return false;
    if (!deepEqual(ao[k], bo[k])) return false;
  }
  return true;
}

/** Arms whose only send to the record's copy is a delete the provider guards. */
const GUARDED_ACTS: ReadonlySet<RollbackActionKind> = new Set([
  'delete',
  'delete-with-final-snapshot',
  'reverse-replacement',
  'reverse-replacement-readopt',
]);
/** Acts a carried copy takes only after the replay reads that AWS still answers its identity. */
export const IDENTITY_READ_ACTS: ReadonlySet<RollbackActionKind> = new Set([
  'revert',
  'restore-policies',
]);
/** Arms that read a carried copy's identity before their first send: a miss stops the run. */
export const CROSS_RUN_READ_ACTS: ReadonlySet<RollbackActionKind> = new Set([
  ...IDENTITY_READ_ACTS,
  'reverse-replacement',
]);
/** Arms that send nothing to the record's copy, and never keep it as the op's. */
const LEAVES_COPY: ReadonlySet<RollbackActionKind> = new Set([
  'skip-mismatch',
  'skip-absent',
  'orphan-flag',
  'orphan-retain',
  'refuse-replacement-routing',
  'refuse-stale-update',
  'unrecoverable-delete',
]);

export function classifyRollbackOp(
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: Set<string>,
  moves: ReplayMoves = NO_MOVES
): RollbackActionKind {
  const action = classifyOnce(op, stateResources, orphanLogicalIds, moves);
  const current = stateResources[op.logicalId];
  if (
    current === undefined ||
    LEAVES_COPY.has(action) ||
    !hasAddressablePhysicalId(current) ||
    moves.carriedCopy?.(op.logicalId, current.physicalId) !== true ||
    physicalIdIsIdentity(
      current.resourceType,
      current.physicalId,
      current.provisionedBy ?? 'sdk'
    ) ||
    // The reversal stamp, and an in-place revert's `maskedValuesLeft` (#9807, #9445), land only after a
    // save recorded the copy: state names it, and taking the step as done sends nothing to it (#9452).
    (action === 'skip-already-done' &&
      (op.reversal !== undefined || op.maskedValuesLeft !== undefined))
  ) {
    return action;
  }
  // Only an earlier run's re-create made the record's copy (#9741), and its id can be reused: act
  // on it only on a vouched link, by a delete the provider guards or a revert after a live
  // identity read (#9445).
  return (GUARDED_ACTS.has(action) || IDENTITY_READ_ACTS.has(action)) &&
    carriedCopyVouched(op, current, moves)
    ? action
    : 'skip-mismatch';
}

/** Whether a link from one of the op's own ids vouches for the record's copy. */
export function carriedCopyVouched(
  op: CompletedOperation,
  current: ResourceState,
  moves: ReplayMoves
): boolean {
  if (VOUCHED_REWRITES.has(op)) return true;
  return linkFroms(op).some((from) => moves.recreatedFrom?.(op.logicalId, from, current) === true);
}

function classifyOnce(
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: Set<string>,
  moves: ReplayMoves
): RollbackActionKind {
  const replacement = isReplacementOp(op);

  if (op.changeType === 'DELETE') return 'unrecoverable-delete';

  if (orphanLogicalIds.has(op.logicalId)) return 'orphan-flag';

  if (op.changeType === 'CREATE') {
    const current = stateResources[op.logicalId];
    if (!current) return 'skip-already-done';
    if (
      (op.physicalId !== undefined && current.physicalId !== op.physicalId) ||
      moves.heldCopy?.(op.logicalId, current.physicalId) === true
    ) {
      return 'skip-mismatch';
    }
    const policy = effectiveDeletionPolicy(
      current.resourceType,
      current.deletionPolicy,
      current.properties
    );
    if (policy === 'Retain') return 'orphan-retain';
    if (policy === 'Snapshot') return 'delete-with-final-snapshot';
    return 'delete';
  }

  const current = stateResources[op.logicalId];
  if (!current) return 'skip-absent';
  if (replacement) {
    if (moves.heldCopy?.(op.logicalId, current.physicalId) === true) return 'skip-mismatch';
    const sameTypeAsOld = recordIsOldType(op, current);
    if (
      recordNamesOldCopy(op, current) &&
      (!sameIdRecreated(op) || sameIdReversalDone(op, current) === true)
    ) {
      return 'skip-already-done';
    }
    // Not skip-mismatch: popping would lose the only record of a retained old resource; the
    // readopt arm can refuse and keep it.
    const retainedOld =
      op.oldResourceRetained ?? op.previousState!.updateReplacePolicy === 'Retain';
    if (
      rollbackCannotAddress(
        current,
        op.resourceType,
        current.provisionedBy ?? op.provisionedBy,
        current.physicalId
      )
    ) {
      if (!resolveReplacementOldType(op).ok) return 'refuse-replacement-routing';
      return retainedOld ? 'reverse-replacement-readopt' : 'reverse-replacement';
    }
    if (retainedOld && op.physicalId !== undefined && !hasAddressablePhysicalId(op)) {
      if (!resolveReplacementOldType(op).ok) return 'refuse-replacement-routing';
      return 'reverse-replacement-readopt';
    }
    if (op.physicalId !== undefined && current.physicalId !== op.physicalId) {
      if (
        sameTypeAsOld &&
        moves.recreatedFrom?.(op.logicalId, op.previousState!.physicalId, current) === true &&
        deepEqual(moves.withMoves(current), moves.withMoves(op.previousState!)) &&
        !heldByAnother(stateResources, op.logicalId, current)
      ) {
        return 'skip-already-done';
      }
      if (!recreatedNewCopy(op, current, moves, stateResources)) return 'skip-mismatch';
    }
    // `??`, not `||`: an explicit false must not fall back to the previous record's policy.
    if (!resolveReplacementOldType(op).ok) return 'refuse-replacement-routing';
    const retained = op.oldResourceRetained ?? op.previousState!.updateReplacePolicy === 'Retain';
    return retained ? 'reverse-replacement-readopt' : 'reverse-replacement';
  }
  // The newer deploy's copy: never this op's to overwrite, and no reason to stop the run.
  if (
    hasAddressablePhysicalId(current) &&
    moves.heldCopy?.(op.logicalId, current.physicalId) === true
  ) {
    return 'skip-mismatch';
  }
  if (staleInPlaceId(op, current, moves, stateResources)) return 'refuse-stale-update';
  // The id moved even where the recorded properties do not show why (a masked or dynamic value).
  if (movedIdLeftForCleanup(op) && current.physicalId === op.physicalId) return 'revert';
  if (nothingToRevert(op, current)) {
    if (templatePoliciesDiffer(current, op.previousState!)) return 'restore-policies';
    return 'skip-already-done';
  }
  if (movedIdLeftForCleanup(op) && current.physicalId !== op.physicalId) return 'skip-mismatch';
  return 'revert';
}

export function nothingToRevert(op: CompletedOperation, current: ResourceState): boolean {
  return (
    op.previousState !== undefined &&
    deepEqual(
      withoutChildRecordMark(op.resourceType, current.properties),
      withoutChildRecordMark(op.resourceType, op.previousState.properties)
    ) &&
    [...unsettledPropertiesOf(current)].every((name) => op.maskedValuesLeft?.includes(name)) &&
    (op.nothingSent === true || !maskedValueMoved(current, op.previousState)) &&
    !childMovedUnderSameRow(op, op.previousState)
  );
}

/**
 * A nested stack updated while its row stayed the same: only the child's own journal says what
 * moved, and replaying that one again skips each op already reverted.
 */
function childMovedUnderSameRow(op: CompletedOperation, previous: ResourceState): boolean {
  return (
    op.resourceType === NESTED_STACK_RESOURCE_TYPE &&
    // Set only where the deploy ran the child.
    op.wasReplaced === false &&
    op.properties !== undefined &&
    deepEqual(
      withoutChildRecordMark(op.resourceType, op.properties),
      withoutChildRecordMark(op.resourceType, previous.properties)
    )
  );
}

/**
 * The record names a copy this in-place update never touched: neither id the op journaled (its
 * own copy before and after), a copy a re-create of this run made from it (#9435), nor one an
 * earlier run's re-create made from it on a vouched link (#9445: the revert reads its identity).
 */
function staleInPlaceId(
  op: CompletedOperation,
  current: ResourceState,
  moves: ReplayMoves,
  stateResources: Record<string, ResourceState>
): boolean {
  return (
    op.physicalId !== undefined &&
    // An unaddressable record names no copy; the revert refuses it on its own.
    hasAddressablePhysicalId(current) &&
    current.physicalId !== op.physicalId &&
    current.physicalId !== op.previousState?.physicalId &&
    moves.ownedTo?.(op.logicalId, op.physicalId) !== current.physicalId &&
    !(
      moves.carriedCopy?.(op.logicalId, current.physicalId) === true &&
      !heldByAnother(stateResources, op.logicalId, current) &&
      carriedCopyVouched(op, current, moves)
    )
  );
}

export function templatePoliciesDiffer(
  current: Pick<ResourceState, 'deletionPolicy' | 'updateReplacePolicy'>,
  previous: Pick<ResourceState, 'deletionPolicy' | 'updateReplacePolicy'>
): boolean {
  return (
    current.deletionPolicy !== previous.deletionPolicy ||
    current.updateReplacePolicy !== previous.updateReplacePolicy
  );
}

export function withPreviousPolicies(
  current: ResourceState,
  previous: Pick<ResourceState, 'deletionPolicy' | 'updateReplacePolicy'>
): ResourceState {
  const {
    deletionPolicy: _deletionPolicy,
    updateReplacePolicy: _updateReplacePolicy,
    ...rest
  } = current;
  return {
    ...rest,
    ...(previous.deletionPolicy !== undefined && { deletionPolicy: previous.deletionPolicy }),
    ...(previous.updateReplacePolicy !== undefined && {
      updateReplacePolicy: previous.updateReplacePolicy,
    }),
  };
}
