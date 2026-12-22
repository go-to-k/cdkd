import { safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import { stackInstanceIdCarriedFrom } from '../../../types/state.js';
import { logicalIdShown, resourceTypeShown } from '../../../provisioning/composite-id.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import type { LockManager } from '../../../state/lock-manager.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { ImportRow } from './types.js';

/**
 * Never record one AWS resource twice across the stack tree: the removed-row record would make the
 * next deploy delete it.
 */
export interface MigrationRecordIndex {
  /** Keys come from `recordKey(resourceType, physicalId)`. */
  held: Map<string, { stackName: string; logicalId: string }>;
  adopted: { key: string; stackName: string; logicalId: string; resourceType: string }[];
}

export function newMigrationRecordIndex(): MigrationRecordIndex {
  return { held: new Map(), adopted: [] };
}

export function recordKey(resourceType: string, physicalId: string): string {
  return JSON.stringify([resourceType, physicalId]);
}

export function registerStackRecords(
  index: MigrationRecordIndex,
  stackName: string,
  rows: readonly ImportRow[],
  deployedOnlyIds: ReadonlySet<string>
): void {
  for (const row of rows) {
    if (row.outcome !== 'imported' || row.physicalId === undefined) continue;
    const key = recordKey(row.resourceType, row.physicalId);
    if (deployedOnlyIds.has(row.logicalId)) {
      index.adopted.push({
        key,
        stackName,
        logicalId: row.logicalId,
        resourceType: row.resourceType,
      });
    } else if (!index.held.has(key)) {
      index.held.set(key, { stackName, logicalId: row.logicalId });
    }
  }
}

/** The caller holds `rootStackName`'s lock; any other stack's lock is taken for the rewrite. */
export async function dropRecordsHeldElsewhere(params: {
  index: MigrationRecordIndex;
  rootStackName: string;
  region: string;
  stateBackend: S3StateBackend;
  lockManager: LockManager;
  owner: string;
  logger: Pick<ConsoleLogger, 'info' | 'warn'>;
}): Promise<string[]> {
  const failed: string[] = [];
  const { index, rootStackName, region, stateBackend, lockManager, owner, logger } = params;
  const byStack = new Map<string, Map<string, string>>();
  for (const entry of index.adopted) {
    const holder = index.held.get(entry.key);
    if (holder === undefined || holder.stackName === entry.stackName) continue;
    const ids = byStack.get(entry.stackName) ?? new Map<string, string>();
    ids.set(entry.logicalId, `${holder.stackName} ${holder.logicalId}`);
    byStack.set(entry.stackName, ids);
    logger.info(
      safeMsg`--migrate-from-cloudformation: ${logicalIdShown(entry.logicalId)} (${resourceTypeShown(entry.resourceType)}) ` +
        safeMsg`in ${entry.stackName}, which the code removed, is the same AWS resource as ` +
        safeMsg`${logicalIdShown(holder.logicalId)} in ${holder.stackName}, so cdkd records it once, under ` +
        `the logical id the code declares, and the next deploy does not delete it.`
    );
  }
  for (const [stackName, ids] of byStack) {
    const ownLock = stackName !== rootStackName;
    try {
      if (ownLock && !(await lockManager.acquireLock(stackName, region, owner, 'import'))) {
        throw new Error('its lock is held by another process');
      }
      try {
        const current = await stateBackend.getState(stackName, region);
        if (current === null) throw new Error('its state record is gone');
        const resources = { ...current.state.resources };
        for (const id of ids.keys()) delete resources[id];
        for (const [logicalId, record] of Object.entries(resources)) {
          const deps = record?.dependencies;
          if (Array.isArray(deps) && deps.some((dep) => ids.has(dep))) {
            resources[logicalId] = { ...record, dependencies: deps.filter((dep) => !ids.has(dep)) };
          }
        }
        const rewritten = {
          ...current.state,
          ...stackInstanceIdCarriedFrom(current.state),
          resources,
        };
        await stateBackend.saveState(stackName, region, rewritten, {
          expectedEtag: current.etag,
        });
      } finally {
        if (ownLock) {
          await lockManager.releaseLock(stackName, region).catch((err: unknown) => {
            logger.warn(
              safeMsg`Failed to release lock for nested stack ${stackName} (${region}): ` +
                safeMsg`${describeAwsFailure(err).detail}`
            );
          });
        }
      }
    } catch (err) {
      for (const id of ids.keys()) {
        failed.push(`${stackName} ${id}`);
        logger.warn(
          safeMsg`--migrate-from-cloudformation: the record of ${logicalIdShown(id)} in ${stackName} could not be ` +
            safeMsg`dropped (${describeAwsFailure(err).detail}), and it names the same AWS resource another ` +
            safeMsg`stack records. Remove that record with ${cdkdRemedy('cdkd state orphan')} (naming it ` +
            `with --resource) before the next deploy, or that deploy deletes the resource.`
        );
      }
    }
  }
  return failed;
}
