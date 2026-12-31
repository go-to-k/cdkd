import { RebootDBInstanceCommand, type DBCluster, type DBInstance } from '@aws-sdk/client-rds';
import { enclosingDeadlineRemainingMs } from '../../../deployment/resource-deadline.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { isProceedDbStatus, isTerminalDbWaitStatus } from '../deletion-protection-compensation.js';
import { modifyDbInstanceWhenAvailable } from '../db-instance-modify-retry.js';
import type { RDSProvider } from '../rds-provider.js';
import {
  instanceParameterGroupPendingReboot,
  instanceParameterGroupSettled,
  instanceRebootApplied,
  parameterGroupSettledStatuses,
} from './instance-members.js';
import { abortableSleep, throwIfReadinessAborted } from '../../deferred-readiness.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import { readsStatusAgain, waitReads } from '../../status-read-again.js';
import { isDbInstanceGone, isDbClusterGone } from '../../final-snapshot/in-flight-delete.js';

/**
 * Wait out only the transition: a member in a lasting state or deleted out of band must not block
 * the update.
 */
export async function waitForMemberAfterClusterChange(
  this: RDSProvider,
  dbInstanceIdentifier: string,
  clusterLogicalId: string,
  transitional: ReadonlySet<string>,
  change: string,
  maxWaitMs = sdkWaitCapMs('AWS::RDS::DBInstance', 1_800_000)
): Promise<void> {
  const startTime = Date.now();
  let delay = 5_000;
  const reads = waitReads(
    this.logger,
    `A member of DBCluster ${clusterLogicalId}`,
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
    const status = read?.value?.DBInstanceStatus;
    if (read && (status === undefined || !transitional.has(status))) return;
    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }
  throw new Error(
    // The member identifier can be secret-derived and is not masked here: name only the cluster.
    safeMsg`Timed out waiting for a member instance of DBCluster ${clusterLogicalId} to finish applying its new ${change}` +
      reads.note()
  );
}

export function requireClusterWhileWaiting(
  this: RDSProvider,
  cluster: DBCluster | undefined,
  logicalId: string,
  change: string
): DBCluster {
  if (cluster === undefined) {
    throw new Error(
      safeMsg`DescribeDBClusters returned no cluster for DBCluster ${logicalId} while waiting for its new ${change}`
    );
  }
  if (isTerminalDbWaitStatus(cluster.Status)) {
    throw new Error(
      safeMsg`DBCluster ${logicalId} entered status ${cluster.Status ?? ''} while applying its new ${change}`
    );
  }
  return cluster;
}

/** `available` can still read before the port change starts; wait for the port itself. */
export async function waitForClusterPortApplied(
  this: RDSProvider,
  dbClusterIdentifier: string,
  logicalId: string,
  port: number,
  maxWaitMs = sdkWaitCapMs('AWS::RDS::DBCluster', 1_800_000)
): Promise<void> {
  const startTime = Date.now();
  let delay = 5_000;
  const reads = waitReads(this.logger, `DBCluster ${logicalId}`, 'ends-on-interrupt');
  while (Date.now() - startTime < maxWaitMs) {
    const read = await reads.answer(() => this.describeDBCluster(dbClusterIdentifier));
    const cluster = read && this.requireClusterWhileWaiting(read.value, logicalId, 'port');
    if (cluster && cluster.Status !== 'modifying' && cluster.Port === port) return;
    this.logger.debug(
      safeMsg`DBCluster ${logicalId} port not applied yet (status ${cluster?.Status ?? 'unknown'})`
    );
    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }
  throw new Error(
    `Timed out waiting for DBCluster ${logicalId} to apply its new port${reads.note()}`
  );
}

/** `available` can still read before the security group swap starts; wait for the group statuses. */
export async function waitForSecurityGroupsApplied(
  this: RDSProvider,
  dbClusterIdentifier: string,
  logicalId: string,
  expected: readonly string[],
  maxWaitMs = sdkWaitCapMs('AWS::RDS::DBCluster', 1_800_000)
): Promise<void> {
  const want = [...new Set(expected)].sort().join(' ');
  const startTime = Date.now();
  let delay = 5_000;
  const reads = waitReads(this.logger, `DBCluster ${logicalId}`, 'ends-on-interrupt');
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
      safeMsg`DBCluster ${logicalId} security groups not settled yet (status ${cluster?.Status ?? 'unknown'})`
    );
    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }
  throw new Error(
    `Timed out waiting for DBCluster ${logicalId} to apply its new VPC security groups${reads.note()}`
  );
}

export async function waitForClusterState(
  this: RDSProvider,
  logicalId: string,
  dbClusterIdentifier: string,
  done: (cluster: DBCluster) => boolean,
  change: string,
  unboundedMaxWaitMs = sdkWaitCapMs('AWS::RDS::DBCluster', 1_800_000)
): Promise<void> {
  const remaining = enclosingDeadlineRemainingMs();
  const maxWaitMs = Number.isFinite(remaining) ? remaining : unboundedMaxWaitMs;
  const startTime = Date.now();
  let delay = 5_000;
  const reads = waitReads(this.logger, `DBCluster ${logicalId}`, 'ends-on-interrupt');
  while (Date.now() - startTime < maxWaitMs) {
    const read = await reads.answer(() => this.describeDBCluster(dbClusterIdentifier));
    const cluster = read && this.requireClusterWhileWaiting(read.value, logicalId, change);
    if (cluster && done(cluster)) return;
    this.logger.debug(
      safeMsg`DBCluster ${logicalId} waiting for its ${change} (status ${cluster?.Status ?? 'unknown'})`
    );
    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }
  throw new Error(safeMsg`Timed out waiting for DBCluster ${logicalId}'s ${change}` + reads.note());
}

export async function waitForClusterAvailable(
  this: RDSProvider,
  logicalId: string,
  dbClusterIdentifier: string,
  maxWaitMs = sdkWaitCapMs('AWS::RDS::DBCluster', 1_800_000),
  doing = 'being created',
  signal?: AbortSignal
): Promise<void> {
  const startTime = Date.now();
  let delay = 5_000;
  const reads = waitReads(this.logger, `DBCluster ${logicalId}`, 'ends-on-interrupt');

  while (Date.now() - startTime < maxWaitMs) {
    throwIfReadinessAborted(signal);
    const read = await reads.answer(() => this.describeDBCluster(dbClusterIdentifier));
    const status = read?.value?.Status;

    this.logger.debug(`DBCluster ${dbClusterIdentifier} status: ${status}`);

    if (status === 'available') return;
    if (isTerminalDbWaitStatus(status)) {
      throw new Error(
        safeMsg`DBCluster ${logicalId} entered status ${status ?? ''} while ${doing}, which it does not leave on its own`
      );
    }

    await abortableSleep((ms) => this.sleep(ms), delay, signal);
    delay = Math.min(delay * 2, 10_000);
  }

  throw new Error(
    `Timed out waiting for DBCluster ${dbClusterIdentifier} to become available${reads.note()}`
  );
}

export async function waitForClusterDeleted(
  this: RDSProvider,
  logicalId: string,
  dbClusterIdentifier: string,
  maxWaitMs = sdkWaitCapMs('AWS::RDS::DBCluster', 1_800_000)
): Promise<void> {
  const startTime = Date.now();
  let delay = 5_000;

  while (Date.now() - startTime < maxWaitMs) {
    try {
      const cluster = await this.describeDBCluster(dbClusterIdentifier);
      const status = cluster?.Status;

      this.logger.debug(`DBCluster ${logicalId} status: ${status}`);

      if (!cluster) return;
    } catch (error) {
      if (isDbClusterGone(error)) {
        return;
      }
      if (!readsStatusAgain(error, this.logger, `DBCluster ${logicalId}`)) throw error;
    }

    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }

  throw new Error(`Timed out waiting for DBCluster ${logicalId} to be deleted`);
}

/** Match the wording: the same fault also refuses a reboot no wait makes possible. */
function isRebootWhileBusyRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'InvalidDBInstanceStateFault' &&
    /can only reboot db instances with state in|in-progress management operation/i.test(
      error.message
    )
  );
}

/**
 * Without the reboot a changed parameter group stays pending-reboot forever. --no-wait skips only
 * the wait for the reboot to finish.
 */
export async function rebootForPendingParameterGroup(
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  sentGroup: string | undefined,
  caRotationRestarts: boolean,
  acceptStorageOptimization: boolean
): Promise<DBInstance> {
  const statuses = parameterGroupSettledStatuses(acceptStorageOptimization);
  const isSettled = (instance: DBInstance): boolean =>
    instanceParameterGroupSettled(instance, sentGroup, caRotationRestarts, statuses);
  const settled = await this.waitForInstanceState(
    logicalId,
    physicalId,
    isSettled,
    'parameter group change to settle'
  );
  if (!instanceParameterGroupPendingReboot(settled)) return settled;
  this.logger.info(
    safeMsg`Rebooting DBInstance ${logicalId} to apply its parameter group (pending-reboot), as CloudFormation does after an update`
  );
  // RDS reads `available` with nothing pending while it still switches monitoring or Performance
  // Insights, and refuses the reboot until it is done.
  let live: DBInstance | undefined = settled;
  await modifyDbInstanceWhenAvailable({
    send: async () => {
      // A reboot whose answer was lost is refused when the SDK repeats it; do not reboot twice.
      if (live !== undefined && isSettled(live) && !instanceParameterGroupPendingReboot(live)) {
        return;
      }
      await this.getClient().send(
        new RebootDBInstanceCommand({ DBInstanceIdentifier: physicalId })
      );
    },
    readStatus: async () => {
      live = await this.describeDBInstance(physicalId);
      const status = live?.DBInstanceStatus;
      // Hold the resend by the same condition as the first send.
      const held = live !== undefined && isProceedDbStatus(status) && !isSettled(live);
      return held ? 'modifying' : status;
    },
    sleep: (ms) => this.sleep(ms),
    logger: this.logger,
    label: 'RDS DBInstance',
    action: 'reboot',
    isRefusal: isRebootWhileBusyRefusal,
    logicalId,
    onInterrupt: 'ends-on-interrupt',
    remainingMs: enclosingDeadlineRemainingMs(),
  });
  if (process.env['CDKD_NO_WAIT'] === 'true') return settled;
  return this.waitForInstanceState(
    logicalId,
    physicalId,
    (instance) => instanceRebootApplied(instance, statuses),
    'reboot to apply its parameter group'
  );
}

export async function waitForInstanceState(
  this: RDSProvider,
  logicalId: string,
  dbInstanceIdentifier: string,
  done: (instance: DBInstance) => boolean,
  change: string,
  signal?: AbortSignal
): Promise<DBInstance> {
  const remaining = enclosingDeadlineRemainingMs();
  const maxWaitMs = Number.isFinite(remaining)
    ? remaining
    : sdkWaitCapMs('AWS::RDS::DBInstance', 1_800_000);
  const startTime = Date.now();
  let delay = 5_000;
  const reads = waitReads(this.logger, `DBInstance ${logicalId}`, 'ends-on-interrupt');
  while (Date.now() - startTime < maxWaitMs) {
    throwIfReadinessAborted(signal);
    const read = await reads.answer(() => this.describeDBInstance(dbInstanceIdentifier));
    const instance = read?.value;
    if (read && instance === undefined) {
      throw new Error(
        safeMsg`DescribeDBInstances returned no instance for DBInstance ${logicalId} while waiting for its ${change}`
      );
    }
    if (isTerminalDbWaitStatus(instance?.DBInstanceStatus)) {
      throw new Error(
        safeMsg`DBInstance ${logicalId} entered status ${instance?.DBInstanceStatus ?? ''} while waiting for its ${change}`
      );
    }
    if (instance && done(instance)) return instance;
    this.logger.debug(
      safeMsg`DBInstance ${logicalId} waiting for its ${change} (status ${instance?.DBInstanceStatus ?? 'unknown'})`
    );
    await abortableSleep((ms) => this.sleep(ms), delay, signal);
    delay = Math.min(delay * 2, 10_000);
  }
  throw new Error(
    safeMsg`Timed out waiting for DBInstance ${logicalId}'s ${change}` + reads.note()
  );
}

export async function waitForInstanceAvailable(
  this: RDSProvider,
  logicalId: string,
  dbInstanceIdentifier: string,
  maxWaitMs = sdkWaitCapMs('AWS::RDS::DBInstance', 1_800_000),
  doing = 'being created',
  signal?: AbortSignal
): Promise<void> {
  const startTime = Date.now();
  let delay = 10_000;
  const reads = waitReads(this.logger, `DBInstance ${logicalId}`, 'ends-on-interrupt');

  while (Date.now() - startTime < maxWaitMs) {
    throwIfReadinessAborted(signal);
    const read = await reads.answer(() => this.describeDBInstance(dbInstanceIdentifier));
    const status = read?.value?.DBInstanceStatus;

    this.logger.debug(`DBInstance ${dbInstanceIdentifier} status: ${status}`);

    if (status === 'available') return;
    if (isTerminalDbWaitStatus(status)) {
      throw new Error(
        safeMsg`DBInstance ${logicalId} entered status ${status ?? ''} while ${doing}, which it does not leave on its own`
      );
    }

    await abortableSleep((ms) => this.sleep(ms), delay, signal);
    delay = Math.min(delay * 2, 10_000);
  }

  throw new Error(
    `Timed out waiting for DBInstance ${dbInstanceIdentifier} to become available${reads.note()}`
  );
}

export async function waitForInstanceDeleted(
  this: RDSProvider,
  logicalId: string,
  dbInstanceIdentifier: string,
  maxWaitMs = sdkWaitCapMs('AWS::RDS::DBInstance', 1_800_000)
): Promise<void> {
  const startTime = Date.now();
  let delay = 10_000;

  while (Date.now() - startTime < maxWaitMs) {
    try {
      const instance = await this.describeDBInstance(dbInstanceIdentifier);
      const status = instance?.DBInstanceStatus;

      this.logger.debug(`DBInstance ${logicalId} status: ${status}`);

      if (!instance) return;
    } catch (error) {
      if (isDbInstanceGone(error)) {
        return;
      }
      if (!readsStatusAgain(error, this.logger, `DBInstance ${logicalId}`)) throw error;
    }

    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }

  throw new Error(`Timed out waiting for DBInstance ${logicalId} to be deleted`);
}
