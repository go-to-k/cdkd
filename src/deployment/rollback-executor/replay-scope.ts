import type {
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

/**
 * One op's replay, as `replaySingle` hands it to an arm (issue #4426): its
 * parameters, plus the per-op values it builds before dispatching on the
 * action. The arms live in `replay-*.ts`; the shared catch stays in
 * `replaySingle`, which is why the one value an arm WRITES is a field here.
 */
export interface ReplayOpScope {
  readonly op: CompletedOperation;
  readonly stateResources: Record<string, ResourceState>;
  readonly stackName: string;
  readonly ctx: RollbackExecutorContext;
  readonly resolver: ReplayResolvers;
  readonly orphanLogicalIds: Set<string>;
  readonly result: RollbackReplayResult;
  readonly onOrphan: ((record: StackOrphanRecord) => void) | undefined;
  /** go-to-k/cdkd#5064: told of a CREATE taken back before `afterOp` saves. */
  readonly onRolledBackCreate: ((create: RolledBackCreate) => void) | undefined;
  readonly inlinePolicyWriters: RollbackInlinePolicyWriters;
  readonly afterOp: ((logicalId: string) => Promise<void> | void) | undefined;
  readonly isInterrupted: (() => boolean) | undefined;
  readonly action: RollbackActionKind;
  readonly logger: Logger;
  /** The op's `plaintext -> {{resolve:...}}` bag; see its doc in `replaySingle`. */
  readonly secrets: RecordedSecretValues;
  readonly opMasker: OpMasker;
  readonly mask: OpMasker['mask'];
  /** go-to-k/cdkd#5096: the logical ids this segment CREATED (its CREATE pass deletes them). */
  readonly createdInSegment: ReadonlySet<string>;
  /**
   * The route a CREATE-rollback arm resolved (issue #1366), read by
   * `replaySingle`'s shared catch for its ROLLBACK_RESOURCE_FAILED event.
   */
  createRollbackRoute: 'sdk' | 'cc-api' | undefined;
  /** go-to-k/cdkd#5064: set when the replay runs this op ahead of its slot. */
  readonly deferral: ReplayDeferral | undefined;
  /**
   * go-to-k/cdkd#6120: where a rollback UPDATE arm queues the delete of an id
   * its `update()` moved off; the replay runs the queue after its last op.
   */
  readonly movedIdCleanups?: MovedIdCleanupQueue | undefined;
  /**
   * go-to-k/cdkd#7724: the logical ids of the resources whose revert failed
   * or was skipped in this replay and that still use this op's new copy (or,
   * go-to-k/cdkd#7736, the resource a rolled-back CREATE made). A re-adopt of
   * the old copy, or the CREATE's delete, leaves it to a re-run while any does.
   */
  /**
   * `peek` (go-to-k/cdkd#8469): a query only, recording nothing for the op
   * (a guard asking before anything is sent).
   */
  readonly readersOnNewCopy?: ((peek?: boolean) => NewCopyReaders) | undefined;
}

/** What {@link ReplayOpScope.readersOnNewCopy} reports (go-to-k/cdkd#7724 / #7736). */
export interface NewCopyReaders {
  /** Resources whose revert failed (a re-run reverts them) that still use the copy. */
  readonly blocking: readonly string[];
  /**
   * Resources skipped as a later attempt's record that still use it: no re-run
   * reverts them, so the copy is kept as a warned, settled keep instead.
   */
  readonly settled: readonly string[];
  /**
   * go-to-k/cdkd#7747: those of `settled` whose revert was settled because its
   * old configuration names a copy lost before the deploy (the rest are a
   * later attempt's records).
   */
  readonly settledLost?: readonly string[] | undefined;
  /**
   * go-to-k/cdkd#8469: those of `settled` the user left in place with
   * `--orphan`: no run of this command reverts them.
   */
  readonly settledOrphaned?: readonly string[] | undefined;
  /** The driver's superseded-resource writer, when it has one. */
  readonly recordSuperseded?: ((entry: SupersededResourceRecord) => void) | undefined;
}

/**
 * Why each of `readers.settled` was settled, as one clause after their ids:
 * a later attempt's record, a revert naming a copy lost before the deploy
 * (#7747), or a resource `--orphan` left at the failed deploy's configuration
 * (#8469). Never a promise that a re-run reverts them.
 */
export function settledReadersWhy(readers: NewCopyReaders): string {
  const lost = new Set(readers.settledLost ?? []);
  const orphaned = new Set(readers.settledOrphaned ?? []);
  const kinds = new Set(
    readers.settled.map((id) => (orphaned.has(id) ? 'orphaned' : lost.has(id) ? 'lost' : 'later'))
  );
  if (kinds.size === 1 && kinds.has('lost')) {
    return 'whose previous configuration names a copy lost before this deploy';
  }
  if (kinds.size === 1 && kinds.has('orphaned')) {
    return "left at the failed deploy's configuration by --orphan";
  }
  return [
    ...(kinds.has('orphaned') ? ['left in place by --orphan'] : []),
    ...(kinds.has('later') ? ["left as a later attempt's"] : []),
    ...(kinds.has('lost') ? ['naming a copy lost before this deploy'] : []),
  ].join(' or ');
}

/**
 * go-to-k/cdkd#5064: a renamed reverse-replacement run AHEAD of the ops that
 * revert to its old name. The create-first arm hands its delete of the new
 * resource to `defer` instead of running it, and the replay runs it at the
 * op's own slot, after those ops moved off the new resource. The handed
 * function never throws.
 *
 * Between the two, no record holds the new resource, so the arm reports it to
 * `onSuperseded` BEFORE `afterOp` saves the old record, and to
 * `onSupersededSettled` once the delete ran: a run killed in between leaves it
 * in `StackState.supersededResources` (#5111), which the next deploy deletes.
 *
 * `keep` is handed only when the new resource IS so recorded: the replay calls
 * it INSTEAD of `finish` when a resource that still uses the new copy did not
 * revert, or on an interrupt, and the entry stays for the next deploy.
 *
 * `postpone` (go-to-k/cdkd#8632) is handed to a reversal whose old copy may
 * survive: unless AWS reports that copy gone, the arm calls it and returns
 * without any write, and the replay runs the whole reversal at its delete step.
 */
export interface ReplayDeferral {
  defer(finish: () => Promise<void>, keep?: (reason: string) => void): void;
  onSuperseded?: ((entry: SupersededResourceRecord) => void) | undefined;
  onSupersededSettled?: ((entry: SupersededResourceRecord) => void) | undefined;
  postpone?: (() => void) | undefined;
}

/**
 * Run a replay arm's `delete()` under the op's bag and the failed deploy's
 * (`RollbackExecutorContext.logOnlyNeedlesFor`) as PRINTING bags
 * (go-to-k/cdkd#2007), so every line the provider logs while deleting is
 * masked by the logger's sink, a provider that never reads
 * `DeleteContext.maskSecrets` included. Printing only: no provider can read
 * either bag back (`withPrintingSecrets`). The bag a rollback deletes with and
 * the name it addresses carry the DEPLOY's resolution, while the op's bag
 * re-resolves the previous generation, so both are bound.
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

/**
 * A replay delete's `DeleteContext.maskStackSecretNames` (go-to-k/cdkd#6772):
 * the stack-wide masker over the bags {@link withReplayDeletePrinting} binds,
 * the op's and the failed deploy's, so the refusal masks in one pass.
 */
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

/**
 * go-to-k/cdkd#5064: report that a CREATE's resource was taken back and its
 * record (`undefined` for none) left `stateResources`: onto `result`, and to
 * the caller's callback BEFORE the arm's `afterOp` saves, so every save from
 * then on retires the logical id's generation. CREATE ops only.
 */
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

/**
 * go-to-k/cdkd#8469: a reversal that would delete its new copy while a reader
 * `--orphan` left in place still uses it, on a route where the copy cannot be
 * kept (deleted before the old one is re-created, or not recordable as
 * superseded), refuses before anything is sent: the new copy stays recorded,
 * the op fails and the journal stays, and the remedy names the flags.
 */
export function refuseRemovingOrphanReadersCopy(
  s: ReplayOpScope,
  current: ResourceState,
  deletedFirst: boolean
): void {
  const readers = s.orphanLogicalIds.size === 0 ? undefined : s.readersOnNewCopy?.(true);
  const orphaned = readers?.settledOrphaned ?? [];
  if (orphaned.length === 0) return;
  const keepable = readers?.recordSuperseded !== undefined && canRecordSuperseded(current, {});
  if (!deletedFirst && keepable) return;
  const one = orphaned.length === 1;
  throw markNonRetryable(
    new CdkdError(
      safeMsg`Not reversing the replacement of ${shownLogicalId(s.op.logicalId)}: ` +
        safeMsg`${orphaned.map(shownLogicalId).join(', ')}, left at the failed deploy's configuration by --orphan, ` +
        safeMsg`still ${one ? 'uses' : 'use'} its new resource (${s.mask(String(displayPhysicalId(current.resourceType, current.physicalId)))}), ` +
        `which this reversal cannot keep. State and the rollback journal keep the new resource: ` +
        safeMsg`re-run with --orphan for ${shownLogicalId(s.op.logicalId)} too to keep its new resource.`,
      'ROLLBACK_NEW_COPY_IN_USE'
    )
  );
}
