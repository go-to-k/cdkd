import { displayPhysicalId } from '../provisioning/secret-physical-id.js';
import type { Logger } from '../types/config.js';
import {
  isMarkFor,
  journalOpPhysicalId,
  retainedOldPhysicalId,
  type ImportedResourceMark,
  type JournalOpIdentitySource,
} from '../types/rollback-journal.js';
import { displaySafe } from '../utils/display-safe.js';
import type { CompletedOperation, RollbackExecutorContext } from './rollback-executor.js';
import { createOpMasker } from './rollback-executor/names.js';
import { journalOpBags } from './secret-name-needles.js';

/** A journal op an import has since put another resource under: how the rollback names it. */
export function displacedPhysicalIdShown(
  op: DisplacedOp,
  logger: Logger,
  physicalId: string | undefined = journalOpPhysicalId(op),
  idType: unknown = op.resourceType
): string | undefined {
  if (physicalId === undefined) return undefined;
  const masker = createOpMasker(logger, new Map());
  for (const properties of journalOpBags(op)) {
    if (properties === undefined) continue;
    masker.addNamed({
      resourceType: op.resourceType,
      properties,
      logicalId: op.logicalId,
      physicalIds: [physicalId],
    });
  }
  return displaySafe(String(masker.mask(String(displayPhysicalId(idType, physicalId)))));
}

export type DisplacedOp = JournalOpIdentitySource & {
  properties?: Record<string, unknown> | undefined;
  attemptedProperties?: Record<string, unknown> | undefined;
  previousState?:
    | {
        properties?: unknown;
        physicalId?: unknown;
        resourceType?: unknown;
      }
    | undefined;
};

export function displacedOpClause(
  op: DisplacedOp,
  marks: readonly ImportedResourceMark[],
  logger: Logger
): string {
  const retainedOld = retainedOldPhysicalId(op);
  if (retainedOld !== undefined && marks.some((m) => isMarkFor(m, op))) {
    const shownOld = displacedPhysicalIdShown(
      op,
      logger,
      retainedOld,
      op.previousState?.resourceType ?? op.resourceType
    );
    const kept =
      op.oldResourceRetained === true
        ? 'but kept it (UpdateReplacePolicy: Retain)'
        : op.oldResourceMaySurvive === 'deferred'
          ? 'and may have kept it (its delete waits for the deploy to succeed)'
          : op.oldResourceMaySurvive !== undefined
            ? 'and may have kept it (its delete was not confirmed)'
            : 'and may have kept it (the journal records no verdict)';
    return (
      `replaced ${shownOld} ${kept}; cdkd import adopted the replacement, so no record of the ` +
      `stack names ${shownOld}`
    );
  }
  const shownId = displacedPhysicalIdShown(op, logger);
  return shownId !== undefined
    ? `recorded ${shownId}, which cdkd import has since replaced under this id`
    : 'recorded no physical id, and cdkd import has since put another resource under this id';
}

/** The event carries no physical id: it would point a cleanup pass at a resource no record names. */
export function recordDisplacedSkips(
  recordEvent: RollbackExecutorContext['recordEvent'],
  stackName: string,
  ops: ReadonlyArray<
    Pick<CompletedOperation, 'logicalId' | 'resourceType' | 'changeType' | 'provisionedBy'>
  >
): void {
  for (const op of ops) {
    recordEvent?.({
      eventType: 'ROLLBACK_RESOURCE_SKIPPED',
      stackName,
      operation: op.changeType,
      logicalId: op.logicalId,
      resourceType: op.resourceType,
      ...(op.provisionedBy && { provisionedBy: op.provisionedBy }),
      reason:
        'cdkd import has since put another resource under this logical id, so the op was not ' +
        'reverted; check the resource it recorded by hand',
    });
  }
}
