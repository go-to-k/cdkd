/**
 * A template-removal DELETE that fails, kept instead of failing the deploy
 * (go-to-k/cdkd#6969).
 *
 * CloudFormation deletes a removed resource in its cleanup phase: a refused
 * delete there is `DELETE_FAILED`, the update stays applied and the stack ends
 * `UPDATE_COMPLETE`. So the deploy keeps the record (the next deploy retries the
 * delete, as it does a skipped one), counts it under `deleteSkipped` (exit 2)
 * and leaves every other change applied. Everything the kept resource depends
 * on is kept with it rather than deleted from under it, as `cdkd destroy` keeps
 * a failed delete's dependencies (go-to-k/cdkd#5670).
 *
 * go-to-k/cdkd#7209: the removal deletes run in the cleanup pass, once the
 * deploy succeeded, and CloudFormation neither cancels a cleanup nor rolls a
 * failed one back. So an interrupt or a fired `--resource-timeout` keeps the
 * removal too: nothing is rolled back, and the next deploy retries it.
 */
import type { DeployEngine, ProvisionCounts } from '../../deploy-engine.js';
import type { ResourceChange, ResourceState } from '../../../types/state.js';
import { isInterruptedWaitError } from '../../../provisioning/interrupt-watch.js';
import { protectionRefusalNote } from '../../../provisioning/protection-refusal.js';
import { deadlineFiredFor } from './helpers.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { getLiveRenderer } from '../../../utils/live-renderer.js';
import { formatResourceLine } from '../../../utils/resource-line.js';

export class RemovalDeletesKept {
  /** Kept logical id -> the failed delete that keeps it (itself for that one). */
  private readonly keptBy = new Map<string, string>();

  /**
   * @param heldForOldCopies go-to-k/cdkd#7204: each removed resource an old
   *   copy kept for a consumer (go-to-k/cdkd#7017) uses, to that old copy. Its
   *   delete is not sent: AWS would refuse it while the old copy uses it.
   */
  constructor(heldForOldCopies: ReadonlyMap<string, string> = new Map()) {
    this.heldForOldCopies = heldForOldCopies;
  }

  private readonly heldForOldCopies: ReadonlyMap<string, string>;

  /**
   * Keeps a removed resource before its delete is sent, when a held old copy
   * uses it (`keepHeld`) or a resource whose delete had to come first was kept
   * (`keepBlocked`). Answers whether it was kept.
   */
  keepUnsent(
    engine: DeployEngine,
    node: {
      logicalId: string;
      change: ResourceChange;
      dependencies: Iterable<string>;
      record: ResourceState | undefined;
    },
    stackName: string,
    counts: ProvisionCounts,
    progress: { current: number; total: number } | undefined
  ): boolean {
    const { logicalId, change, record } = node;
    const oldCopy = this.heldForOldCopies.get(logicalId);
    if (oldCopy !== undefined) {
      this.keepHeld(engine, logicalId, change, oldCopy, record, stackName, counts, progress);
      return true;
    }
    const blocker = this.blockerOf(node.dependencies);
    if (blocker === undefined) return false;
    this.keepBlocked(engine, logicalId, change, blocker, record, stackName, counts, progress);
    return true;
  }

  /**
   * Keep `logicalId`, a removed resource `oldCopy` uses, without sending its
   * delete: a stack importing this stack's outputs still names the old copy
   * (go-to-k/cdkd#7204). Counted and warned like a failed delete, so what it
   * uses is kept with it.
   */
  private keepHeld(
    engine: DeployEngine,
    logicalId: string,
    change: ResourceChange,
    oldCopy: string,
    record: ResourceState | undefined,
    stackName: string,
    counts: ProvisionCounts,
    progress: { current: number; total: number } | undefined
  ): void {
    this.keptBy.set(logicalId, logicalId);
    if (progress) progress.current++;
    counts.deleteSkipped++;
    const reason = `the old ${oldCopy} still uses it and waits for the stacks importing this stack's outputs`;
    getLiveRenderer().removeTask(logicalId);
    engine.logger.warn(
      safeMsg`${logicalId} (${change.resourceType}) was removed from the template, but ${reason}, so it stays in AWS and its cdkd state record was KEPT: the next 'cdkd deploy' deletes it.`
    );
    engine.recordEvent({
      eventType: 'RESOURCE_SKIPPED',
      stackName,
      operation: 'DELETE',
      logicalId,
      resourceType: change.resourceType,
      ...(record?.provisionedBy && { provisionedBy: record.provisionedBy }),
      ...(record?.physicalId && { physicalId: record.physicalId }),
      reason,
    });
  }

  /**
   * Keep `logicalId` after its template-removal delete threw `error`.
   * `provisionResource` already printed it and recorded `RESOURCE_FAILED`;
   * this adds the warning and the count. The state record is still in
   * `resources`: the delete threw before it dropped it. A delete AWS refused
   * for the resource's deletion protection says so (go-to-k/cdkd#7635): the
   * retry the warning promises fails the same way while the flag is on.
   */
  keepFailure(
    engine: DeployEngine,
    logicalId: string,
    change: ResourceChange,
    error: unknown,
    counts: ProvisionCounts,
    progress: { current: number; total: number } | undefined,
    physicalId?: string
  ): void {
    this.keptBy.set(logicalId, logicalId);
    if (progress) progress.current++;
    counts.deleteSkipped++;
    const why =
      engine.interrupted || isInterruptedWaitError(error)
        ? 'its delete was interrupted, so it may still be in AWS'
        : deadlineFiredFor(error, logicalId)
          ? 'its delete did not finish within --resource-timeout (AWS may still complete it)'
          : `its delete failed${protectionRefusalNote(error, physicalId)}, so it stays in AWS`;
    engine.logger.warn(
      safeMsg`${logicalId} (${change.resourceType}) was removed from the template, but ${why}, and its cdkd state record was KEPT: the next 'cdkd deploy' retries the delete. The deploy's other changes stay applied, as CloudFormation's cleanup phase leaves them.`
    );
  }

  /**
   * The failed delete keeping this resource, when one of the resources whose
   * delete had to come first (`dependencies`, its dependents) was kept.
   */
  private blockerOf(dependencies: Iterable<string>): string | undefined {
    for (const dependency of dependencies) {
      const blocker = this.keptBy.get(dependency);
      if (blocker !== undefined) return blocker;
    }
    return undefined;
  }

  /** Keep `logicalId` untouched because `blocker`'s delete failed. */
  private keepBlocked(
    engine: DeployEngine,
    logicalId: string,
    change: ResourceChange,
    blocker: string,
    record: ResourceState | undefined,
    stackName: string,
    counts: ProvisionCounts,
    progress: { current: number; total: number } | undefined
  ): void {
    this.keptBy.set(logicalId, blocker);
    if (progress) progress.current++;
    counts.deleteSkipped++;
    const reason = `${blocker} depends on it and its delete failed`;
    const prefix = progress ? `[${progress.current}/${progress.total}] ` : '  ';
    getLiveRenderer().removeTask(logicalId);
    engine.logger.info(
      safeMsg`${prefix}${formatResourceLine('skipped', logicalId, change.resourceType, `not deleted (${reason})`)}`
    );
    engine.recordEvent({
      eventType: 'RESOURCE_SKIPPED',
      stackName,
      operation: 'DELETE',
      logicalId,
      resourceType: change.resourceType,
      ...(record?.provisionedBy && { provisionedBy: record.provisionedBy }),
      ...(record?.physicalId && { physicalId: record.physicalId }),
      reason,
    });
  }
}

/**
 * go-to-k/cdkd#7209: keep removed resources whose delete was never sent, for
 * `why`: each is warned about, recorded as `RESOURCE_SKIPPED` and answered in
 * the count (`deleteSkipped`, exit 2). Their records stay, and the next deploy
 * deletes them.
 */
export function keepRemovalsUnsent(
  engine: DeployEngine,
  stackName: string,
  removals: ReadonlyArray<{
    logicalId: string;
    change: ResourceChange;
    record: ResourceState | undefined;
  }>,
  why: 'failed' | 'interrupted' | 'consumer-failed' | 'cleanup-failed'
): number {
  const reason =
    why === 'failed'
      ? 'the deploy failed before its cleanup deleted it'
      : why === 'interrupted'
        ? 'the deploy was interrupted before its cleanup deleted it'
        : why === 'consumer-failed'
          ? "a stack of this run that imports this stack's outputs did not deploy, and may still use it"
          : "its nested stack's cleanup could not run";
  for (const { logicalId, change, record } of removals) {
    getLiveRenderer().removeTask(logicalId);
    engine.logger.warn(
      safeMsg`${logicalId} (${change.resourceType}) was removed from the template, but ${reason}, so it stays in AWS and its cdkd state record was KEPT: the next 'cdkd deploy' deletes it.`
    );
    engine.recordEvent({
      eventType: 'RESOURCE_SKIPPED',
      stackName,
      operation: 'DELETE',
      logicalId,
      resourceType: change.resourceType,
      ...(record?.provisionedBy && { provisionedBy: record.provisionedBy }),
      ...(record?.physicalId && { physicalId: record.physicalId }),
      reason,
    });
  }
  return removals.length;
}
