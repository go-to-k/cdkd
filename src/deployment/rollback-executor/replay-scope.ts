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
  /** Failed readers whose live value is the new copy's credential. */
  readonly settledLanded?: readonly string[] | undefined;
  /** Failed readers that may hold the new copy's credential: nothing ruled it out. */
  readonly settledUnconfirmed?: readonly string[] | undefined;
  readonly recordSuperseded?: ((entry: SupersededResourceRecord) => void) | undefined;
  /** What a kept credential copy's entry must carry; `extra` is read only for such a copy. */
  readonly credentialHold?:
    | ((extra?: () => readonly string[]) => HeldCredentialReaders | undefined)
    | undefined;
  /** Completed ops not yet reverted whose records still name the copy, read lazily. */
  readonly unreverted?: (() => readonly string[]) | undefined;
}

export function settledReadersWhy(readers: NewCopyReaders): string {
  const lost = new Set(readers.settledLost ?? []);
  const orphaned = new Set(readers.settledOrphaned ?? []);
  const landed = new Set(readers.settledLanded ?? []);
  const unconfirmed = new Set(readers.settledUnconfirmed ?? []);
  const kinds = new Set(
    readers.settled.map((id) =>
      orphaned.has(id)
        ? 'orphaned'
        : unconfirmed.has(id)
          ? 'unconfirmed'
          : landed.has(id)
            ? 'landed'
            : lost.has(id)
              ? 'lost'
              : 'later'
    )
  );
  if (kinds.size === 1 && kinds.has('landed')) {
    return 'whose failed update already holds its new credential in AWS';
  }
  if (kinds.size === 1 && kinds.has('unconfirmed')) {
    return 'whose failed update may already hold its new credential in AWS (cdkd could not rule it out)';
  }
  if (kinds.size === 1 && kinds.has('lost')) {
    return 'whose previous configuration names a copy lost before this deploy';
  }
  if (kinds.size === 1 && kinds.has('orphaned')) {
    return "left at the failed deploy's configuration by --orphan";
  }
  return [
    ...(kinds.has('orphaned') ? ['left in place by --orphan'] : []),
    ...(kinds.has('landed') ? ['holding its new credential after a failed update'] : []),
    ...(kinds.has('unconfirmed') ? ['maybe holding its new credential after a failed update'] : []),
    ...(kinds.has('later') ? ["left as a later attempt's"] : []),
    ...(kinds.has('lost') ? ['naming a copy lost before this deploy'] : []),
  ].join(' or ');
}

/**
 * Report onSuperseded BEFORE afterOp saves the old record: until the delete, no other record holds
 * the new resource.
 */
export interface ReplayDeferral {
  defer(
    /** `finalReaders`: who is still on the copy after every revert; held if the delete fails. */
    finish: (finalReaders?: () => HeldCredentialReaders | undefined) => Promise<void>,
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
  op: { logicalId: string; changeType: string; nameGeneration?: unknown },
  record: ResourceState | undefined
): void {
  if (op.changeType !== 'CREATE') return;
  const create: RolledBackCreate = {
    logicalId: op.logicalId,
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
  const holders = [
    ...new Set([
      ...(readers?.settledOrphaned ?? []),
      ...(readers?.settledLanded ?? []),
      ...(readers?.settledUnconfirmed ?? []),
    ]),
  ].sort();
  if (readers === undefined || holders.length === 0) return;
  const keepable = readers.recordSuperseded !== undefined && canRecordSuperseded(current, {});
  if (!deletedFirst && keepable) return;
  const one = holders.length === 1;
  throw markNonRetryable(
    new CdkdError(
      safeMsg`Not reversing the replacement of ${shownLogicalId(s.op.logicalId)}: ` +
        safeMsg`${holders.map(shownLogicalId).join(', ')}, ${settledReadersWhy({ ...readers, settled: holders })}, ` +
        safeMsg`still ${one ? 'uses' : 'use'} its new resource (${s.mask(String(displayPhysicalId(current.resourceType, current.physicalId)))}), ` +
        `which this reversal cannot keep. State and the rollback journal keep the new resource: ` +
        safeMsg`re-run with --orphan for ${shownLogicalId(s.op.logicalId)} too to keep its new resource.`,
      'ROLLBACK_NEW_COPY_IN_USE'
    )
  );
}
