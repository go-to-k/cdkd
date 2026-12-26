import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import type {
  HeldCredentialReaders,
  ResourceState,
  StackOrphanRecord,
  SupersededResourceRecord,
} from '../../types/state.js';
import type { RolledBackCreate } from '../../state/name-generation.js';
import type { Logger } from '../../types/config.js';
import type { RollbackInlinePolicyWriters } from '../inline-policy-claims.js';
import type { RecordedSecretValues } from '../secret-redaction.js';
import { withPrintingSecrets } from '../resource-secrets-scope.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { CdkdError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import { markNonRetryable } from '../retryable-errors.js';
import { shownLogicalId } from './messages.js';
import { canRecordSuperseded } from '../superseded-resources.js';
import type { OpMasker } from './names.js';
import type { MovedIdCleanupQueue } from './replay-moved-id-cleanup.js';
import type { ReplayResolvers } from './replay-secrets.js';
import type {
  CompletedOperation,
  RollbackActionKind,
  RollbackExecutorContext,
  RollbackReplayResult,
} from './types.js';

export interface ReplayOpScope {
  readonly op: CompletedOperation;
  readonly stateResources: Record<string, ResourceState>;
  readonly stackName: string;
  readonly ctx: RollbackExecutorContext;
  readonly resolver: ReplayResolvers;
  readonly orphanLogicalIds: Set<string>;
  readonly result: RollbackReplayResult;
  readonly onOrphan: ((record: StackOrphanRecord) => void) | undefined;
  readonly onRolledBackCreate: ((create: RolledBackCreate) => void) | undefined;
  readonly inlinePolicyWriters: RollbackInlinePolicyWriters;
  readonly afterOp: ((logicalId: string) => Promise<void> | void) | undefined;
  readonly isInterrupted: (() => boolean) | undefined;
  readonly action: RollbackActionKind;
  readonly logger: Logger;
  readonly secrets: RecordedSecretValues;
  readonly opMasker: OpMasker;
  readonly mask: OpMasker['mask'];
  readonly createdInSegment: ReadonlySet<string>;
  createRollbackRoute: 'sdk' | 'cc-api' | undefined;
  readonly deferral: ReplayDeferral | undefined;
  readonly movedIdCleanups?: MovedIdCleanupQueue | undefined;
  readonly readersOnNewCopy?: ((peek?: boolean) => NewCopyReaders) | undefined;
}

export interface NewCopyReaders {
  readonly blocking: readonly string[];
  readonly settled: readonly string[];
  readonly settledLost?: readonly string[] | undefined;
  readonly settledOrphaned?: readonly string[] | undefined;
  /** Readers whose op started after a rotated credential's new copy existed: never deleted. */
  readonly settledStarted?: readonly string[] | undefined;
  /** Kept rotated keys owned by this IAM user, which its delete refuses over. */
  readonly settledHeldKeys?: readonly string[] | undefined;
  /** Logical ids whose copy listed in `supersededResources` records a dependency on this one. */
  readonly settledListed?: readonly string[] | undefined;
  /** Created resources this replay kept in state, whose record depends on this one. */
  readonly settledKept?: readonly string[] | undefined;
  /** Ops whose step, still to run, deletes a copy depending on this one and may keep it. */
  readonly pending?: readonly string[] | undefined;
  /** Failed ops whose copy depending on this one stays, in state or listed. */
  readonly failedCopies?: readonly string[] | undefined;
  readonly recordSuperseded?: ((entry: SupersededResourceRecord) => void) | undefined;
  /** What a kept credential copy's entry must carry. */
  readonly credentialHold?: (() => HeldCredentialReaders | undefined) | undefined;
}

export function settledReadersWhy(readers: NewCopyReaders): string {
  const lost = new Set(readers.settledLost ?? []);
  const orphaned = new Set(readers.settledOrphaned ?? []);
  const started = new Set(readers.settledStarted ?? []);
  const heldKeys = new Set(readers.settledHeldKeys ?? []);
  const listed = new Set(readers.settledListed ?? []);
  const kept = new Set(readers.settledKept ?? []);
  const pending = new Set(readers.pending ?? []);
  const failed = new Set(readers.failedCopies ?? []);
  const kinds = new Set(
    readers.settled.map((id) =>
      orphaned.has(id)
        ? 'orphaned'
        : heldKeys.has(id)
          ? 'held'
          : started.has(id)
            ? 'started'
            : lost.has(id)
              ? 'lost'
              : listed.has(id)
                ? 'listed'
                : kept.has(id)
                  ? 'kept'
                  : pending.has(id)
                    ? 'pending'
                    : failed.has(id)
                      ? 'failed'
                      : 'later'
    )
  );
  if (kinds.size === 1 && kinds.has('started')) {
    return 'whose operation in the failed deploy may have read its new credential';
  }
  if (kinds.size === 1 && kinds.has('held')) {
    return 'a rotated access key cdkd keeps for its readers';
  }
  if (kinds.size === 1 && kinds.has('lost')) {
    return 'whose previous configuration names a copy lost before this deploy';
  }
  if (kinds.size === 1 && kinds.has('orphaned')) {
    return "left at the failed deploy's configuration by --orphan";
  }
  if (kinds.size === 1 && kinds.has('listed')) {
    return 'whose other copy state keeps for the next deploy to delete';
  }
  if (kinds.size === 1 && kinds.has('kept')) {
    return 'which this rollback keeps in state';
  }
  if (kinds.size === 1 && kinds.has('pending')) {
    return 'whose own rollback step, still to run, may keep its copy';
  }
  if (kinds.size === 1 && kinds.has('failed')) {
    return 'whose copy stays after its rollback step failed';
  }
  return [
    ...(kinds.has('orphaned') ? ['left in place by --orphan'] : []),
    ...(kinds.has('started') ? ['maybe holding its new credential from the failed deploy'] : []),
    ...(kinds.has('held') ? ['a kept rotated access key'] : []),
    ...(kinds.has('later') ? ["left as a later attempt's"] : []),
    ...(kinds.has('lost') ? ['naming a copy lost before this deploy'] : []),
    ...(kinds.has('listed') ? ['with a copy the next deploy deletes'] : []),
    ...(kinds.has('kept') ? ['kept in state by this rollback'] : []),
    ...(kinds.has('pending') ? ['with a rollback step still to run that may keep it'] : []),
    ...(kinds.has('failed') ? ['with a copy its failed rollback step kept'] : []),
  ].join(' or ');
}

/**
 * Report onSuperseded BEFORE afterOp saves the old record: until the delete, no other record holds
 * the new resource.
 */
export interface ReplayDeferral {
  defer(
    finish: () => Promise<void>,
    keep?: (reason: string, held?: HeldCredentialReaders) => Promise<void>
  ): void;
  onSuperseded?: ((entry: SupersededResourceRecord) => void) | undefined;
  onSupersededSettled?: ((entry: SupersededResourceRecord) => void) | undefined;
  postpone?: (() => void) | undefined;
}

/**
 * Bind both bags: the delete carries the deploy's resolution, the op's bag the previous
 * generation's. Printing only.
 */
export function withReplayDeletePrinting<T>(
  scope: Pick<ReplayOpScope, 'ctx' | 'op' | 'secrets'>,
  fn: () => T
): T {
  const deployBag = scope.ctx.logOnlyNeedlesFor?.(scope.op.logicalId);
  return withPrintingSecrets(scope.secrets, () =>
    deployBag === undefined ? fn() : withPrintingSecrets(deployBag, fn)
  );
}

export function replayStackMask(scope: {
  ctx: Pick<ReplayOpScope['ctx'], 'maskStackSecretNames' | 'logOnlyNeedlesFor'>;
  op: { logicalId: string };
  secrets: RecordedSecretValues;
}): ((text: string) => string) | undefined {
  return scope.ctx.maskStackSecretNames?.([
    scope.secrets,
    scope.ctx.logOnlyNeedlesFor?.(scope.op.logicalId),
  ]);
}

/** Call before the arm's afterOp, so every later save retires the logical id's generation. */
export function noteRolledBackCreate(
  scope: {
    result: Pick<RollbackReplayResult, 'rolledBackCreates'>;
    onRolledBackCreate: ((create: RolledBackCreate) => void) | undefined;
  },
  op: { logicalId: string; resourceType?: string; changeType: string; nameGeneration?: unknown },
  record: ResourceState | undefined
): void {
  if (op.changeType !== 'CREATE') return;
  const create: RolledBackCreate = {
    logicalId: op.logicalId,
    ...(op.resourceType !== undefined && { resourceType: op.resourceType }),
    record,
    ...(op.nameGeneration !== undefined && { nameGeneration: op.nameGeneration }),
  };
  scope.result.rolledBackCreates.push(create);
  scope.onRolledBackCreate?.(create);
}

export function refuseRemovingOrphanReadersCopy(
  s: ReplayOpScope,
  current: ResourceState,
  deletedFirst: boolean
): void {
  const readers = s.readersOnNewCopy?.(true);
  if (readers === undefined) return;
  const keepable = readers.recordSuperseded !== undefined && canRecordSuperseded(current, {});
  if (!deletedFirst && keepable) return;
  // Not the hook: an unlisted copy's later delete is unchanged without one.
  const pending = deletedFirst || !canRecordSuperseded(current, {}) ? (readers.pending ?? []) : [];
  const holders = [
    ...new Set([
      ...(readers.settledOrphaned ?? []),
      ...(readers.settledStarted ?? []),
      ...(readers.settledHeldKeys ?? []),
      ...(readers.settledListed ?? []),
      ...(readers.settledKept ?? []),
      ...(readers.failedCopies ?? []),
      ...pending,
    ]),
  ].sort();
  if (holders.length === 0) return;
  const one = holders.length === 1;
  throw markNonRetryable(
    new CdkdError(
      safeMsg`Not reversing the replacement of ${shownLogicalId(s.op.logicalId)}: ` +
        safeMsg`${holders.map(shownLogicalId).join(', ')}, ${settledReadersWhy({ ...readers, settled: holders })}, ` +
        safeMsg`still ${one ? 'uses' : 'use'} its new resource (${s.mask(String(displayPhysicalId(current.resourceType, current.physicalId)))}), ` +
        `which this reversal cannot keep. State and the rollback journal keep the new resource: ` +
        ((readers.settledStarted?.length ?? 0) > 0
          ? // `--orphan` of such a rotation is refused: deploying again keeps the new key.
            safeMsg`run ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} to go forward with it.`
          : safeMsg`re-run with --orphan for ${shownLogicalId(s.op.logicalId)} too to keep its new resource.`),
      'ROLLBACK_NEW_COPY_IN_USE'
    )
  );
}
