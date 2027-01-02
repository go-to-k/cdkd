import { isAccessDeniedError } from '../../provisioning/name-lookup.js';
import { isMarkedNonRetryable } from '../retryable-errors/marks.js';
import type { ResourceState } from '../../types/state.js';
import { safeMsg } from '../../utils/display-safe.js';
import { shownLogicalId } from './messages.js';
import type { ReplayStep } from './plan/replay-order.js';
import { type LateFailedOpsRun, stringDependencies } from './replay-completed-settle.js';
import { type RunAgain, refusedOutright, withOwnCounts } from './replay-wave.js';
import type { RevertsAhead } from './reverts-ahead.js';
import { warnOfFailedReadersBehind } from './readers-behind.js';
import { regeneratedRevision } from './regenerated-scope.js';
import type {
  CompletedOperation,
  FailedOperation,
  RollbackExecutorContext,
  RollbackReplayResult,
} from './types.js';

const NEVER_TWICE: ReadonlySet<string> = new Set([
  // Each send may start a new deployment.
  'AWS::ECS::Service',
  // The failed Update's revert may have resolved the value the deploy wrote.
  'AWS::SSM::Parameter',
  'AWS::SecretsManager::Secret',
]);

const neverTwice = (op: CompletedOperation, error: unknown): boolean =>
  NEVER_TWICE.has(op.resourceType) || isMarkedNonRetryable(error);

const IN_USE_NAME = /InUse|DependencyViolation|HasDependen/i;
const IN_USE_TEXT =
  /\bResourceInUse\b|\b(?:in use|being used|(?:used|referenced) by|using (?:it|this)|associated with|attached to)\b/i;

/**
 * Whether a revert AWS refused ahead of a failed Update may run again behind it: only when AWS says
 * something still uses the resource. A revert refused for anything else may have sent part of
 * itself, which a second run would send twice.
 */
export function mayPassBehind(op: CompletedOperation, error: unknown): boolean {
  if (neverTwice(op, error) || !refusedOutright(error)) return false;
  let inUse = false;
  for (let link: unknown = error, depth = 0; link instanceof Error && depth < 8; depth++) {
    if (isAccessDeniedError(link)) return false;
    inUse ||= IN_USE_NAME.test(link.name) || IN_USE_TEXT.test(link.message);
    link = link.cause;
  }
  return inUse;
}

interface AheadScope {
  ahead: ReadonlyMap<FailedOperation, RevertsAhead> | undefined;
  /** The failed operations that have not run yet, kept current by the replay. */
  lateQueue: readonly FailedOperation[];
  result: RollbackReplayResult;
  stateResources: Readonly<Record<string, ResourceState>>;
  where: {
    stackName: string;
    ctx: Pick<RollbackExecutorContext, 'logger' | 'region'>;
    failedOps: Set<CompletedOperation>;
    /** Whether nothing of this replay is left to run for the id. */
    settled: (logicalId: string) => boolean;
  };
  interrupted: () => boolean;
  runOp: (op: CompletedOperation, counts: RollbackReplayResult, again?: RunAgain) => Promise<void>;
}

/** Runs the reverts that go ahead of a late failed Update, and again behind it those it blocked. */
export class RevertsAheadRun {
  /** The reverts to run behind the failed Update, each with how to report one left unrun. */
  private readonly refused = new Map<CompletedOperation, () => void>();

  private readonly scope: AheadScope;

  constructor(scope: AheadScope) {
    this.scope = scope;
  }

  /** What `f` waits for. Its own dependencies too: their outcome decides whether it is held. */
  waitsFor(
    f: FailedOperation,
    awaits: ReadonlyMap<FailedOperation, ReadonlySet<string>> | undefined
  ): string[] {
    const own = this.scope.ahead?.get(f)?.awaits;
    return own !== undefined
      ? [...own]
      : [...(awaits?.get(f) ?? []), ...stringDependencies(f.previousState?.dependencies)];
  }

  awaited(op: CompletedOperation): boolean {
    const { lateQueue, ahead } = this.scope;
    return lateQueue.some((f) => ahead?.get(f)?.first.has(op.logicalId) === true);
  }

  /** The steps of `wave` that go ahead: each late op may wait for all of them. */
  waveOf(wave: readonly ReplayStep[]): readonly ReplayStep[] {
    if (this.scope.lateQueue.some((f) => this.scope.ahead?.has(f) !== true)) return [];
    const end = wave.findIndex(({ op }) => !this.awaited(op));
    return end === -1 ? wave : wave.slice(0, end);
  }

  /** The reverts still to run again: each is on the failed deploy's configuration until then. */
  pending(): Iterable<CompletedOperation> {
    return this.refused.keys();
  }

  /**
   * Whether the late ops `op` goes ahead of wait for nothing behind the leading reverts. A step
   * that reads `op` would otherwise run between its refusal and its second run.
   */
  private failedUpdateIsNext(op: CompletedOperation): boolean {
    const { lateQueue, ahead, where } = this.scope;
    const waiting = lateQueue.flatMap((f) => ahead?.get(f) ?? []);
    const leads = (id: string): boolean => waiting.some(({ first }) => first.has(id));
    return waiting
      .filter(({ first }) => first.has(op.logicalId))
      .every(({ awaits }) => [...awaits].every((id) => where.settled(id) || leads(id)));
  }

  private waitsForRefused(op: CompletedOperation): boolean {
    const refused = new Set([...this.refused.keys()].map(({ logicalId }) => logicalId));
    if (refused.size === 0) return false;
    return [...(this.scope.ahead?.values() ?? [])].some(({ waits }) =>
      [...(waits.get(op.logicalId) ?? [])].some((id) => refused.has(id))
    );
  }

  /** `again` takes what this does not: a refusal by another step of the same wave. */
  async run(
    op: CompletedOperation,
    into = this.scope.result,
    again?: RunAgain
  ): Promise<void | 'not-sent'> {
    if (!this.awaited(op)) return this.scope.runOp(op, into, again);
    const { stateResources, interrupted, result, where } = this.scope;
    const { logger } = where.ctx;
    const before = stateResources[op.logicalId];
    if (this.waitsForRefused(op)) {
      this.refused.set(op, () => {
        logger.warn(
          safeMsg`Rollback: ${shownLogicalId(op.logicalId)} was not rolled back: it waits for a resource that could not be rolled back`
        );
        where.failedOps.add(op);
        result.failures++;
      });
      return 'not-sent';
    }
    await withOwnCounts(into, (counts) =>
      this.scope.runOp(op, counts, (error, tell, failed) => {
        if (
          interrupted() ||
          !this.failedUpdateIsNext(op) ||
          !mayPassBehind(op, error) ||
          stateResources[op.logicalId] !== before
        ) {
          if (neverTwice(op, error) || again?.(error, tell, failed) !== true) return false;
          counts.warnings = 0;
          return true;
        }
        this.refused.set(op, () => {
          tell();
          failed();
          result.failures++;
        });
        counts.warnings = 0;
        logger.info(
          safeMsg`  Rollback: ${shownLogicalId(op.logicalId)} could not be rolled back before the failed update that uses it; trying again after it`
        );
        return true;
      })
    );
  }

  private readonly reverted = new Set<string>();
  /** Each late op that ran, with the regenerated revision it read. */
  private readonly readAt = new Map<FailedOperation, number>();

  /**
   * `held` without the ops reverted here, which a dependency re-created later still moves, and
   * with the reverts still to run again.
   */
  stillHeld(held: Iterable<string> = []): string[] {
    const waiting = [...this.refused.keys()].map(({ logicalId }) => logicalId);
    return [...[...held].filter((id) => !this.reverted.has(id)), ...waiting];
  }

  /** After a pass over the late `ops`: runs the reverts that waited for it. */
  async lateRan(ops: readonly FailedOperation[], { reverted }: LateFailedOpsRun): Promise<void> {
    for (const op of ops) {
      this.readAt.set(op, regeneratedRevision());
      if (this.scope.ahead?.has(op) === true && reverted.includes(op.logicalId)) {
        this.reverted.add(op.logicalId);
      }
    }
    for (const op of [...this.refused.keys()]) {
      if (this.scope.interrupted()) return;
      if (this.awaited(op) || this.waitsForRefused(op)) continue;
      this.refused.delete(op);
      await this.scope.runOp(op, this.scope.result);
    }
  }

  /**
   * After the last step: reports the reverts that never ran behind the failed Update, and the late
   * ops whose secret a later step (a nested stack) generated again.
   */
  end(): void {
    for (const tell of this.refused.values()) tell();
    const { stateResources, where } = this.scope;
    for (const [op, revision] of this.readAt) {
      warnOfFailedReadersBehind([op], stateResources, where.stackName, where.ctx, revision);
    }
  }
}
