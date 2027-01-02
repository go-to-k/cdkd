import { isAccessDeniedError } from '../../provisioning/name-lookup.js';
import { isMarkedNonRetryable } from '../retryable-errors/marks.js';
import type { Logger } from '../../types/config.js';
import type { ResourceState } from '../../types/state.js';
import { safeMsg } from '../../utils/display-safe.js';
import { shownLogicalId } from './messages.js';
import type { ReplayStep } from './plan/replay-order.js';
import { type LateFailedOpsRun, stringDependencies } from './replay-completed-settle.js';
import { type RunAgain, refusedOutright, withOwnCounts } from './replay-wave.js';
import type { RevertsAhead } from './reverts-ahead.js';
import type { CompletedOperation, FailedOperation, RollbackReplayResult } from './types.js';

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
  logger: Logger;
  interrupted: () => boolean;
  runOp: (op: CompletedOperation, counts: RollbackReplayResult, again?: RunAgain) => Promise<void>;
}

/** Runs the reverts that go ahead of a late failed Update, and again behind it those it blocked. */
export class RevertsAheadRun {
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

  /** `again` takes what this does not: a refusal by another step of the same wave. */
  async run(op: CompletedOperation, into = this.scope.result, again?: RunAgain): Promise<void> {
    const { stateResources, interrupted, result, logger } = this.scope;
    const before = stateResources[op.logicalId];
    await withOwnCounts(into, (counts) =>
      this.scope.runOp(op, counts, (error, tell, failed) => {
        if (interrupted() || !mayPassBehind(op, error) || stateResources[op.logicalId] !== before) {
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

  /** `held` without the ops reverted here: a dependency re-created later still moves those. */
  stillHeld(held: Iterable<string> = []): string[] {
    return [...held].filter((id) => !this.reverted.has(id));
  }

  /** After a pass over the late `ops`: runs the reverts that waited for it. */
  async lateRan(ops: readonly FailedOperation[], { reverted }: LateFailedOpsRun): Promise<void> {
    for (const op of ops) {
      if (this.scope.ahead?.has(op) === true && reverted.includes(op.logicalId)) {
        this.reverted.add(op.logicalId);
      }
    }
    for (const op of [...this.refused.keys()]) {
      if (this.scope.interrupted()) return;
      if (this.awaited(op)) continue;
      this.refused.delete(op);
      await this.scope.runOp(op, this.scope.result);
    }
  }

  /** Reports the refusals an interrupt kept from a second run. */
  tellLeft(): void {
    for (const tell of this.refused.values()) tell();
  }
}
