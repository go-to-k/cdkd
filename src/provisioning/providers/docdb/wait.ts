import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import type { DocDBProvider } from '../docdb-provider.js';
import {
  DescribeDBClustersCommand,
  DescribeDBInstancesCommand,
  type DBCluster,
  type DBInstance,
} from '@aws-sdk/client-docdb';
import { enclosingDeadlineRemainingMs } from '../../../deployment/resource-deadline.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { isDocDBNotFoundError } from '../docdb-shared.js';
import {
  deleteAfterProtectionFlipWithFinalSnapshot,
  isTerminalDbWaitStatus,
} from '../deletion-protection-compensation.js';
import { SETTLE_MAX_WAIT_MS, DEADLINE_MARGIN_MS, CLUSTER_AVAILABLE_MAX_WAIT_MS } from './shared.js';
import { abortableSleep, throwIfReadinessAborted } from '../../deferred-readiness.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import { readsStatusAgain, waitReads } from '../../status-read-again.js';
import { isDbClusterGone, isDbInstanceGone } from '../../final-snapshot/in-flight-delete.js';

/** A timeout here is a warning, not a failure: AWS already accepted the change. */
export async function waitForApplied<T>(
  this: DocDBProvider,
  logicalId: string,
  applied: ReadonlyMap<string, (live: T | undefined) => boolean>,
  read: () => Promise<T | undefined>,
  maxWaitMs = SETTLE_MAX_WAIT_MS
): Promise<void> {
  if (applied.size === 0) return;
  const capMs = Math.min(maxWaitMs, enclosingDeadlineRemainingMs() - DEADLINE_MARGIN_MS);
  const startTime = Date.now();
  let delay = 2_000;
  const reads = waitReads(this.logger, `DocDB ${logicalId}`, 'ends-on-interrupt');
  for (;;) {
    const live = await reads.answer(read);
    const pending = [...applied].filter(([, isApplied]) => !live || !isApplied(live.value));
    if (pending.length === 0) return;
    if (Date.now() - startTime + delay >= capMs) {
      const keys = pending.map(([key]) => key).join(', ');
      this.logger.warn(
        safeMsg`${logicalId}: the new ${keys} did not read back when cdkd stopped waiting${reads.note()}; AWS accepted the change, so cdkd drift may report the old value as the baseline. Once it applies, run ${cdkdRemedy('cdkd drift', '--accept')}.`
      );
      return;
    }
    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }
}

export async function describeDBCluster(this: DocDBProvider, dbClusterIdentifier: string) {
  const response = await this.getClient().send(
    new DescribeDBClustersCommand({
      DBClusterIdentifier: dbClusterIdentifier,
    })
  );
  return response.DBClusters?.[0];
}

export async function describeDBInstance(this: DocDBProvider, dbInstanceIdentifier: string) {
  const response = await this.getClient().send(
    new DescribeDBInstancesCommand({
      DBInstanceIdentifier: dbInstanceIdentifier,
    })
  );
  return response.DBInstances?.[0];
}

export async function waitForMemberAfterClusterChange(
  this: DocDBProvider,
  dbInstanceIdentifier: string,
  clusterLogicalId: string,
  transitional: ReadonlySet<string>,
  change: string,
  maxWaitMs = sdkWaitCapMs('AWS::DocDB::DBInstance', 1_800_000)
): Promise<void> {
  const startTime = Date.now();
  let delay = 5_000;
  const reads = waitReads(
    this.logger,
    `A member of DocDB DBCluster ${clusterLogicalId}`,
    'ends-on-interrupt'
  );
  while (Date.now() - startTime < maxWaitMs) {
    let read: { value: DBInstance | undefined } | undefined;
    try {
      read = await reads.answer(() => this.describeDBInstance(dbInstanceIdentifier));
    } catch (error) {
      if (isDocDBNotFoundError(error, 'DBInstanceNotFoundFault')) return;
      throw error;
    }
    const status = read?.value?.DBInstanceStatus;
    if (read && (status === undefined || !transitional.has(status))) return;
    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }
  // Don't name the member: its id may be secret-derived and this masking bag doesn't cover it.
  throw new Error(
    safeMsg`Timed out waiting for a member instance of DocDB DBCluster ${clusterLogicalId} to finish applying its new ${change}` +
      reads.note()
  );
}

export function requireClusterWhileWaiting(
  this: DocDBProvider,
  cluster: DBCluster | undefined,
  logicalId: string,
  change: string
): DBCluster {
  if (cluster === undefined) {
    throw new Error(
      safeMsg`DescribeDBClusters returned no cluster for DocDB DBCluster ${logicalId} while waiting for its new ${change}`
    );
  }
  if (isTerminalDbWaitStatus(cluster.Status)) {
    throw new Error(
      safeMsg`DocDB DBCluster ${logicalId} entered status ${cluster.Status ?? ''} while applying its new ${change}`
    );
  }
  return cluster;
}

/** `available` alone can read before the port change starts. */
export async function waitForClusterPortApplied(
  this: DocDBProvider,
  dbClusterIdentifier: string,
  logicalId: string,
  port: number,
  maxWaitMs = sdkWaitCapMs('AWS::DocDB::DBCluster', 1_800_000)
): Promise<void> {
  const startTime = Date.now();
  let delay = 5_000;
  const reads = waitReads(this.logger, `DocDB DBCluster ${logicalId}`, 'ends-on-interrupt');
  while (Date.now() - startTime < maxWaitMs) {
    const read = await reads.answer(() => this.describeDBCluster(dbClusterIdentifier));
    const cluster = read && this.requireClusterWhileWaiting(read.value, logicalId, 'port');
    if (cluster && cluster.Status !== 'modifying' && cluster.Port === port) return;
    this.logger.debug(
      safeMsg`DocDB DBCluster ${logicalId} port not applied yet (status ${cluster?.Status ?? 'unknown'})`
    );
    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }
  throw new Error(
    `Timed out waiting for DocDB DBCluster ${logicalId} to apply its new port${reads.note()}`
  );
}

/** Not `modifying` alone can read before the SG swap starts; also check group statuses. */
export async function waitForSecurityGroupsApplied(
  this: DocDBProvider,
  dbClusterIdentifier: string,
  logicalId: string,
  expected: readonly string[],
  maxWaitMs = sdkWaitCapMs('AWS::DocDB::DBCluster', 1_800_000)
): Promise<void> {
  const want = [...new Set(expected)].sort().join(' ');
  const startTime = Date.now();
  let delay = 5_000;
  const reads = waitReads(this.logger, `DocDB DBCluster ${logicalId}`, 'ends-on-interrupt');
  while (Date.now() - startTime < maxWaitMs) {
    const read = await reads.answer(() => this.describeDBCluster(dbClusterIdentifier));
    const cluster =
      read && this.requireClusterWhileWaiting(read.value, logicalId, 'VPC security groups');
    const groups = cluster?.VpcSecurityGroups ?? [];
    const ids = groups
      .map((group) => group.VpcSecurityGroupId ?? '')
      .sort()
      .join(' ');
    const settled =
      cluster !== undefined &&
      cluster.Status !== 'modifying' &&
      groups.every((group) => group.Status === 'active') &&
      ids === want;
    if (settled) return;
    this.logger.debug(
      safeMsg`DocDB DBCluster ${logicalId} security groups not settled yet (status ${cluster?.Status ?? 'unknown'})`
    );
    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }
  throw new Error(
    `Timed out waiting for DocDB DBCluster ${logicalId} to apply its new VPC security groups${reads.note()}`
  );
}

export async function deleteAfterProtectionFlip(
  this: DocDBProvider,
  logicalId: string,
  physicalId: string,
  send: () => Promise<unknown>
): Promise<void> {
  await deleteAfterProtectionFlipWithFinalSnapshot({
    stateFault: 'InvalidDBClusterStateFault',
    send,
    noun: 'cluster',
    label: 'DocDB DBCluster',
    logicalId,
    read: async () => {
      const current = await this.describeDBCluster(physicalId);
      return current === undefined
        ? undefined
        : { deletionProtection: current.DeletionProtection, status: current.Status };
    },
    sleep: (ms) => this.sleep(ms),
    logger: this.logger,
    remainingMs: enclosingDeadlineRemainingMs(),
  });
}

export async function waitForClusterAvailable(
  this: DocDBProvider,
  logicalId: string,
  dbClusterIdentifier: string,
  maxWaitMs = sdkWaitCapMs('AWS::DocDB::DBCluster', CLUSTER_AVAILABLE_MAX_WAIT_MS),
  signal?: AbortSignal
): Promise<void> {
  const startTime = Date.now();
  let delay = 5_000;
  const reads = waitReads(this.logger, `DocDB DBCluster ${logicalId}`, 'ends-on-interrupt');

  while (Date.now() - startTime < maxWaitMs) {
    throwIfReadinessAborted(signal);
    const read = await reads.answer(() => this.describeDBCluster(dbClusterIdentifier));
    const status = read?.value?.Status;

    this.logger.debug(`DocDB DBCluster ${dbClusterIdentifier} status: ${status}`);

    if (status === 'available') return;
    if (isTerminalDbWaitStatus(status)) {
      throw new Error(
        safeMsg`DocDB DBCluster ${logicalId} entered status ${status ?? ''} while being created, which it does not leave on its own`
      );
    }

    await abortableSleep((ms) => this.sleep(ms), delay, signal);
    delay = Math.min(delay * 2, 10_000);
  }

  throw new Error(
    `Timed out waiting for DocDB DBCluster ${dbClusterIdentifier} to become available${reads.note()}`
  );
}

export async function waitForClusterDeleted(
  this: DocDBProvider,
  logicalId: string,
  dbClusterIdentifier: string,
  maxWaitMs = sdkWaitCapMs('AWS::DocDB::DBCluster', 1_800_000)
): Promise<void> {
  const startTime = Date.now();
  let delay = 5_000;

  while (Date.now() - startTime < maxWaitMs) {
    try {
      const cluster = await this.describeDBCluster(dbClusterIdentifier);
      const status = cluster?.Status;

      this.logger.debug(`DocDB DBCluster ${logicalId} status: ${status}`);

      if (!cluster) return;
    } catch (error) {
      if (isDbClusterGone(error)) {
        return;
      }
      if (!readsStatusAgain(error, this.logger, `DocDB DBCluster ${logicalId}`)) throw error;
    }

    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }

  throw new Error(`Timed out waiting for DocDB DBCluster ${logicalId} to be deleted`);
}

export async function waitForInstanceAvailable(
  this: DocDBProvider,
  logicalId: string,
  dbInstanceIdentifier: string,
  maxWaitMs = sdkWaitCapMs('AWS::DocDB::DBInstance', 1_800_000),
  signal?: AbortSignal
): Promise<void> {
  const startTime = Date.now();
  let delay = 10_000;
  const reads = waitReads(this.logger, `DocDB DBInstance ${logicalId}`, 'ends-on-interrupt');

  while (Date.now() - startTime < maxWaitMs) {
    throwIfReadinessAborted(signal);
    const read = await reads.answer(() => this.describeDBInstance(dbInstanceIdentifier));
    const status = read?.value?.DBInstanceStatus;

    this.logger.debug(`DocDB DBInstance ${dbInstanceIdentifier} status: ${status}`);

    if (status === 'available') return;
    if (isTerminalDbWaitStatus(status)) {
      throw new Error(
        safeMsg`DocDB DBInstance ${logicalId} entered status ${status ?? ''} while being created, which it does not leave on its own`
      );
    }

    await abortableSleep((ms) => this.sleep(ms), delay, signal);
    delay = Math.min(delay * 2, 10_000);
  }

  throw new Error(
    `Timed out waiting for DocDB DBInstance ${dbInstanceIdentifier} to become available${reads.note()}`
  );
}

export async function waitForInstanceDeleted(
  this: DocDBProvider,
  dbInstanceIdentifier: string,
  maxWaitMs = sdkWaitCapMs('AWS::DocDB::DBInstance', 1_800_000)
): Promise<void> {
  const startTime = Date.now();
  let delay = 10_000;

  while (Date.now() - startTime < maxWaitMs) {
    try {
      const instance = await this.describeDBInstance(dbInstanceIdentifier);
      const status = instance?.DBInstanceStatus;

      this.logger.debug(`DocDB DBInstance ${dbInstanceIdentifier} status: ${status}`);

      if (!instance) return;
    } catch (error) {
      if (isDbInstanceGone(error)) {
        return;
      }
      if (!readsStatusAgain(error, this.logger, `DocDB DBInstance ${dbInstanceIdentifier}`))
        throw error;
    }

    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }

  throw new Error(`Timed out waiting for DocDB DBInstance ${dbInstanceIdentifier} to be deleted`);
}
