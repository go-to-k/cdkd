import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import type { NeptuneProvider } from '../neptune-provider.js';
import {
  DescribeDBClustersCommand,
  DescribeDBInstancesCommand,
  type DBCluster,
  type DBInstance,
} from '@aws-sdk/client-neptune';
import {
  deadlineSleep,
  enclosingDeadlineRemainingMs,
} from '../../../deployment/resource-deadline.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { isTerminalDbWaitStatus } from '../deletion-protection-compensation.js';
import { CLUSTER_AVAILABLE_MAX_WAIT_MS, DEADLINE_MARGIN_MS, SETTLE_MAX_WAIT_MS } from './shared.js';
import { abortableSleep, throwIfReadinessAborted } from '../../deferred-readiness.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import { readsStatusAgain, waitReads } from '../../status-read-again.js';
import { isDbClusterGone, isDbInstanceGone } from '../../final-snapshot/in-flight-delete.js';

export async function waitForApplied(
  this: NeptuneProvider,
  logicalId: string,
  what: string,
  applied: () => Promise<boolean>,
  maxWaitMs?: number
): Promise<void> {
  if (await this.pollUntilSettled(applied, maxWaitMs)) return;
  this.logger.warn(
    safeMsg`${logicalId}: the new ${what} did not read back when cdkd stopped waiting; AWS accepted it, so cdkd drift may report the old value as the baseline. Once it applies, run ${cdkdRemedy('cdkd drift', '--accept')}.`
  );
}

export async function pollUntilSettled(
  this: NeptuneProvider,
  settled: () => Promise<boolean>,
  maxWaitMs = SETTLE_MAX_WAIT_MS
): Promise<boolean> {
  const capMs = Math.min(maxWaitMs, enclosingDeadlineRemainingMs() - DEADLINE_MARGIN_MS);
  const startTime = Date.now();
  let delay = 2_000;
  const reads = waitReads(this.logger, 'Neptune', 'ends-on-interrupt');
  for (;;) {
    if (await reads.next(settled)) return true;
    if (Date.now() - startTime + delay >= capMs) return false;
    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }
}

export async function describeDBCluster(this: NeptuneProvider, dbClusterIdentifier: string) {
  const response = await this.getClient().send(
    new DescribeDBClustersCommand({
      DBClusterIdentifier: dbClusterIdentifier,
    })
  );
  return response.DBClusters?.[0];
}

export async function describeDBInstance(this: NeptuneProvider, dbInstanceIdentifier: string) {
  const response = await this.getClient().send(
    new DescribeDBInstancesCommand({
      DBInstanceIdentifier: dbInstanceIdentifier,
    })
  );
  return response.DBInstances?.[0];
}

export async function waitForMemberAfterSecurityGroupChange(
  this: NeptuneProvider,
  dbInstanceIdentifier: string,
  clusterLogicalId: string,
  maxWaitMs = sdkWaitCapMs('AWS::Neptune::DBInstance', 1_800_000)
): Promise<void> {
  const startTime = Date.now();
  let delay = 5_000;
  const reads = waitReads(
    this.logger,
    `A member of Neptune DBCluster ${clusterLogicalId}`,
    'ends-on-interrupt'
  );
  while (Date.now() - startTime < maxWaitMs) {
    let read: { value: DBInstance | undefined } | undefined;
    try {
      read = await reads.answer(() => this.describeDBInstance(dbInstanceIdentifier));
    } catch (error) {
      if (this.isNotFoundError(error, 'DBInstanceNotFoundFault')) return;
      throw error;
    }
    if (read && read.value?.DBInstanceStatus !== 'modifying') return;
    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }
  // Do not name the member instance: its id can be secret-derived and this cluster's masking bag
  // does not cover it.
  throw new Error(
    safeMsg`Timed out waiting for a member instance of Neptune DBCluster ${clusterLogicalId} to finish applying its new VPC security groups` +
      reads.note()
  );
}

export function requireClusterWhileWaiting(
  this: NeptuneProvider,
  cluster: DBCluster | undefined,
  logicalId: string
): DBCluster {
  if (cluster === undefined) {
    throw new Error(
      safeMsg`DescribeDBClusters returned no cluster for Neptune DBCluster ${logicalId} while waiting for its new VPC security groups`
    );
  }
  if (isTerminalDbWaitStatus(cluster.Status)) {
    throw new Error(
      safeMsg`Neptune DBCluster ${logicalId} entered status ${cluster.Status ?? ''} while applying its new VPC security groups`
    );
  }
  return cluster;
}

/**
 * A status other than `modifying` can be read before the group swap starts, so also require the
 * VPC security groups to be exactly `expected` and all active.
 */
export async function waitForSecurityGroupsApplied(
  this: NeptuneProvider,
  dbClusterIdentifier: string,
  logicalId: string,
  expected: readonly string[],
  maxWaitMs = sdkWaitCapMs('AWS::Neptune::DBCluster', 1_800_000)
): Promise<void> {
  const want = [...new Set(expected)].sort().join(' ');
  const startTime = Date.now();
  let delay = 5_000;
  const reads = waitReads(this.logger, `Neptune DBCluster ${logicalId}`, 'ends-on-interrupt');
  while (Date.now() - startTime < maxWaitMs) {
    const read = await reads.answer(() => this.describeDBCluster(dbClusterIdentifier));
    const cluster = read && this.requireClusterWhileWaiting(read.value, logicalId);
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
      safeMsg`Neptune DBCluster ${logicalId} security groups not settled yet (status ${cluster?.Status ?? 'unknown'})`
    );
    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }
  throw new Error(
    `Timed out waiting for Neptune DBCluster ${logicalId} to apply its new VPC security groups${reads.note()}`
  );
}

export async function waitForClusterAvailable(
  this: NeptuneProvider,
  logicalId: string,
  dbClusterIdentifier: string,
  during = 'being created',
  maxWaitMs = sdkWaitCapMs('AWS::Neptune::DBCluster', CLUSTER_AVAILABLE_MAX_WAIT_MS),
  signal?: AbortSignal
): Promise<void> {
  const startTime = Date.now();
  let delay = 5_000;
  const reads = waitReads(this.logger, `Neptune DBCluster ${logicalId}`, 'ends-on-interrupt');

  while (Date.now() - startTime < maxWaitMs) {
    throwIfReadinessAborted(signal);
    const read = await reads.answer(() => this.describeDBCluster(dbClusterIdentifier));
    const status = read?.value?.Status;

    this.logger.debug(`Neptune DBCluster ${dbClusterIdentifier} status: ${status}`);

    if (status === 'available') return;
    if (isTerminalDbWaitStatus(status)) {
      throw new Error(
        safeMsg`Neptune DBCluster ${logicalId} entered status ${status ?? ''} while ${during}, which it does not leave on its own`
      );
    }

    await abortableSleep((ms) => this.sleep(ms), delay, signal);
    delay = Math.min(delay * 2, 10_000);
  }

  throw new Error(
    `Timed out waiting for Neptune DBCluster ${dbClusterIdentifier} to become available${reads.note()}`
  );
}

export async function waitForClusterDeleted(
  this: NeptuneProvider,
  logicalId: string,
  dbClusterIdentifier: string,
  maxWaitMs = sdkWaitCapMs('AWS::Neptune::DBCluster', 1_800_000)
): Promise<void> {
  const startTime = Date.now();
  let delay = 5_000;

  while (Date.now() - startTime < maxWaitMs) {
    try {
      const cluster = await this.describeDBCluster(dbClusterIdentifier);
      const status = cluster?.Status;

      this.logger.debug(`Neptune DBCluster ${logicalId} status: ${status}`);

      if (!cluster) return;
    } catch (error) {
      if (isDbClusterGone(error)) {
        return;
      }
      if (!readsStatusAgain(error, this.logger, `Neptune DBCluster ${logicalId}`)) throw error;
    }

    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }

  throw new Error(`Timed out waiting for Neptune DBCluster ${logicalId} to be deleted`);
}

export async function waitForInstanceAvailable(
  this: NeptuneProvider,
  logicalId: string,
  dbInstanceIdentifier: string,
  maxWaitMs = sdkWaitCapMs('AWS::Neptune::DBInstance', 1_800_000),
  signal?: AbortSignal
): Promise<void> {
  const startTime = Date.now();
  let delay = 10_000;
  const reads = waitReads(this.logger, `Neptune DBInstance ${logicalId}`, 'ends-on-interrupt');

  while (Date.now() - startTime < maxWaitMs) {
    throwIfReadinessAborted(signal);
    const read = await reads.answer(() => this.describeDBInstance(dbInstanceIdentifier));
    const status = read?.value?.DBInstanceStatus;

    this.logger.debug(`Neptune DBInstance ${dbInstanceIdentifier} status: ${status}`);

    if (status === 'available') return;
    if (isTerminalDbWaitStatus(status)) {
      throw new Error(
        safeMsg`Neptune DBInstance ${logicalId} entered status ${status ?? ''} while being created, which it does not leave on its own`
      );
    }

    await abortableSleep((ms) => this.sleep(ms), delay, signal);
    delay = Math.min(delay * 2, 10_000);
  }

  throw new Error(
    `Timed out waiting for Neptune DBInstance ${dbInstanceIdentifier} to become available${reads.note()}`
  );
}

export async function waitForInstanceDeleted(
  this: NeptuneProvider,
  dbInstanceIdentifier: string,
  maxWaitMs = sdkWaitCapMs('AWS::Neptune::DBInstance', 1_800_000)
): Promise<void> {
  const startTime = Date.now();
  let delay = 10_000;

  while (Date.now() - startTime < maxWaitMs) {
    try {
      const instance = await this.describeDBInstance(dbInstanceIdentifier);
      const status = instance?.DBInstanceStatus;

      this.logger.debug(`Neptune DBInstance ${dbInstanceIdentifier} status: ${status}`);

      if (!instance) return;
    } catch (error) {
      if (isDbInstanceGone(error)) {
        return;
      }
      if (!readsStatusAgain(error, this.logger, `Neptune DBInstance ${dbInstanceIdentifier}`))
        throw error;
    }

    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }

  throw new Error(`Timed out waiting for Neptune DBInstance ${dbInstanceIdentifier} to be deleted`);
}

export function sleep(this: NeptuneProvider, ms: number): Promise<void> {
  return deadlineSleep(ms);
}
