import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import type {
  HeldCredentialReaders,
  ResourceState,
  StackOrphanRecord,
  SupersededResourceRecord,
} from '../../types/state.js';
import type { RolledBackCreate } from '../../state/name-generation.js';
import type { ReplayMoves } from './plan/classify.js';
import type { Logger } from '../../types/config.js';
import type { RollbackInlinePolicyWriters } from '../inline-policy-claims.js';
import type { RecordedSecretValues } from '../secret-redaction.js';
import { withPrintingSecrets } from '../resource-secrets-scope.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { CdkdError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import { markNonRetryable } from '../retryable-errors.js';
import {
  ATTEMPTING,
  orphanRemedy,
  recordRollbackSkip,
  rerunRollbackPhrase,
  shownLogicalId,
} from './messages.js';
import { stillNamingNewCopy } from './delete-first-readers.js';
import { reversalVerdict } from './plan/new-copy-readers.js';
import type { OpMasker } from './names.js';
import type { MovedIdCleanupQueue } from './replay-moved-id-cleanup.js';
import type { KeptNewCopy } from './kept-until-cleanup.js';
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
  readonly movedIdCleanups: MovedIdCleanupQueue;
  readonly readersOnNewCopy?: ((peek?: boolean) => NewCopyReaders) | undefined;
  readonly moves?: ReplayMoves | undefined;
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
  /** Of `settledListed`, those whose copy this replay's moved-id cleanup still deletes. */
  readonly settledListedQueued?: readonly string[] | undefined;
  /** Created resources this replay kept in state, whose record depends on this one. */
  readonly settledKept?: readonly string[] | undefined;
  /** Copies this replay left live in AWS, recorded nowhere, whose record depends on this one. */
  readonly settledLeftLive?: readonly string[] | undefined;
  /** Failed UPDATEs whose revert has not landed and whose attempt may read this one. */
  readonly settledAttempting?: readonly string[] | undefined;
  /** Failed ops whose copy depending on this one stays, in state or listed. */
  readonly failedCopies?: readonly string[] | undefined;
  readonly recordSuperseded?: ((entry: SupersededResourceRecord) => void) | undefined;
  /** Hands over a recorded copy the replay's own cleanup may free; false when it will not. */
  readonly keptUntilCleanup?: ((kept: KeptNewCopy) => boolean) | undefined;
  /** What a kept credential copy's entry must carry. */
  readonly credentialHold?: (() => HeldCredentialReaders | undefined) | undefined;
}

/** Why a reversal keeps the new copy its settled readers still use. */
export function keptWhileRead(readers: NewCopyReaders): string {
  const orphaned = readers.settledOrphaned ?? [];
  if (orphaned.length > 0) {
    return safeMsg`${orphaned.map(shownLogicalId).join(', ')}, left at the failed deploy's configuration by --orphan, still ${orphaned.length === 1 ? 'uses' : 'use'} it`;
  }
  const kept = [
    readers.settledStarted,
    readers.settledHeldKeys,
    readers.settledListed,
    readers.settledKept,
    readers.settledLeftLive,
    readers.settledAttempting,
  ].some((ids) => (ids?.length ?? 0) > 0);
  return kept
    ? safeMsg`${readers.settled.map(shownLogicalId).join(', ')}, ${settledReadersWhy(readers)}, still ${readers.settled.length === 1 ? 'uses' : 'use'} it`
    : 'a resource that references it did not revert';
}

export function settledReadersWhy(readers: NewCopyReaders): string {
  const lost = new Set(readers.settledLost ?? []);
  const orphaned = new Set(readers.settledOrphaned ?? []);
  const started = new Set(readers.settledStarted ?? []);
  const heldKeys = new Set(readers.settledHeldKeys ?? []);
  const listed = new Set(readers.settledListed ?? []);
  const queued = new Set(readers.settledListedQueued ?? []);
  const kept = new Set(readers.settledKept ?? []);
  const left = new Set(readers.settledLeftLive ?? []);
  const attempting = new Set(readers.settledAttempting ?? []);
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
              : queued.has(id)
                ? 'queued'
                : listed.has(id)
                  ? 'listed'
                  : kept.has(id)
                    ? 'kept'
                    : left.has(id)
                      ? 'left'
                      : attempting.has(id)
                        ? 'attempting'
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
  if (kinds.size === 1 && kinds.has('left')) {
    return 'whose copy this rollback leaves in AWS without tracking it';
  }
  if (kinds.size === 1 && kinds.has('attempting')) return ATTEMPTING;
  if (kinds.size === 1 && kinds.has('queued')) {
    return 'whose copy it moved off is deleted at the end of this rollback unless another resource still reads it';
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
    ...(kinds.has('left') ? ['with a copy this rollback leaves in AWS untracked'] : []),
    ...(kinds.has('attempting') ? ['with a failed update this rollback has not reverted'] : []),
    ...(kinds.has('queued')
      ? ['with a moved-off copy this rollback deletes last unless another resource reads it']
      : []),
    ...(kinds.has('failed') ? ['with a copy its failed rollback step kept'] : []),
  ].join(' or ');
}

/**
 * Report onSuperseded BEFORE afterOp saves the old record: until the delete, no other record holds
 * the new resource.
 */
export interface ReplayDeferral {
  defer(
    finish: () => Promise<boolean>,
    keep: ((reason: string, held?: HeldCredentialReaders) => Promise<void>) | undefined,
    keepUnlisted: (reason: string, remedy: string) => Promise<void>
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

const ROLLBACK_NEW_COPY_HELD = 'ROLLBACK_NEW_COPY_HELD';

/** Settles a refusal no re-run can change: warns, counts a skip, and lets the replay go on. */
export function settleHeldNewCopy(
  error: unknown,
  op: CompletedOperation,
  scope: {
    ctx: RollbackExecutorContext;
    stackName: string;
    result: RollbackReplayResult;
  }
): boolean {
  if (!(error instanceof CdkdError) || error.code !== ROLLBACK_NEW_COPY_HELD) return false;
  scope.ctx.logger.warn(error.message);
  recordRollbackSkip(
    { ...scope, mask: (t) => t },
    op,
    'A copy the rollback keeps still uses its new resource, so the replacement is left as the deploy made it.'
  );
  return true;
}

export function refuseRemovingOrphanReadersCopy(
  s: ReplayOpScope,
  current: ResourceState,
  deletedFirst: boolean
): void {
  const readers = s.readersOnNewCopy?.(true);
  // A reader whose revert AWS refuses for good stays on the record naming this copy.
  const lost = readers === undefined ? [] : stillNamingNewCopy(s, readers.settledLost ?? []);
  const verdict = reversalVerdict(readers, current, deletedFirst, lost);
  if (verdict.kind === 'proceed' || readers === undefined) return;
  const holders = [...verdict.holders];
  const one = holders.length === 1;
  if (verdict.kind === 'held') {
    throw markNonRetryable(
      new CdkdError(
        safeMsg`  Rollback: not reversing the replacement of ${shownLogicalId(s.op.logicalId)}: ` +
          safeMsg`${holders.map(shownLogicalId).join(', ')}, ${settledReadersWhy({ ...readers, settled: holders })}, ` +
          safeMsg`still ${one ? 'uses' : 'use'} its new resource (${s.mask(String(displayPhysicalId(current.resourceType, current.physicalId)))}), ` +
          `which this reversal cannot keep, so it is left as the deploy made it. ` +
          safeMsg`Run ${proseQuoted(cdkdRemedy('cdkd deploy', s.stackName))} to re-converge it.`,
        ROLLBACK_NEW_COPY_HELD
      )
    );
  }
  throw markNonRetryable(
    new CdkdError(
      safeMsg`Not reversing the replacement of ${shownLogicalId(s.op.logicalId)}: ` +
        safeMsg`${holders.map(shownLogicalId).join(', ')}, ${settledReadersWhy({ ...readers, settled: holders })}, ` +
        safeMsg`still ${one ? 'uses' : 'use'} its new resource (${s.mask(String(displayPhysicalId(current.resourceType, current.physicalId)))}), ` +
        `which this reversal cannot keep. State and the rollback journal keep the new resource: ` +
        ((readers.settledStarted?.length ?? 0) > 0
          ? // `--orphan` of such a rotation is refused: deploying again keeps the new key.
            safeMsg`run ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} to go forward with it.`
          : s.ctx.nestedChildRevert === true
            ? orphanRemedy(s.op.logicalId, s.ctx).clause.trimStart()
            : holders.every((id) => readers.settledListedQueued?.includes(id) === true)
              ? safeMsg`if this rollback deletes ${one ? 'that copy' : 'those copies'} at its end, re-running ${rerunRollbackPhrase(s.ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'))} reverses it.`
              : safeMsg`re-run with --orphan for ${shownLogicalId(s.op.logicalId)} too to keep its new resource.`),
      'ROLLBACK_NEW_COPY_IN_USE'
    )
  );
}
