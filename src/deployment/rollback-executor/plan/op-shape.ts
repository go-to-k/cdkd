// Predicates on a journaled op's own fields: the state layer imports them, so no runtime imports.
import type { FailedOperation, OldTypeSources } from '../types.js';

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

export function journaledOldTypes(op: OldTypeSources): {
  stamped: string | undefined;
  recorded: string | undefined;
} {
  return {
    stamped: nonEmpty(op.previousResourceType) ? op.previousResourceType : undefined,
    recorded: nonEmpty(op.previousState?.resourceType) ? op.previousState.resourceType : undefined,
  };
}

export function isTypeChangeOp(op: OldTypeSources): boolean {
  const { stamped, recorded } = journaledOldTypes(op);
  return (
    (stamped !== undefined && stamped !== op.resourceType) ||
    (recorded !== undefined && recorded !== op.resourceType)
  );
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

export function recreatesDeletedOld(op: FailedOperation): boolean {
  return (
    op.changeType === 'UPDATE' &&
    op.oldDeletedBeforeCreate === true &&
    op.previousState !== undefined
  );
}

export function isReplacementOrphan(op: FailedOperation): boolean {
  return op.changeType === 'CREATE' && op.replacedPhysicalId !== undefined;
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
