import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { deleteThenWaitGone, isNamed, statusOrGone } from './direct-delete-wait.js';
import type { DirectDelete } from '../write-only-delete-parameters.js';

/**
 * go-to-k/cdkd#7515: `AWS::RDS::DBInstance` `DeleteAutomatedBackups: false`
 * on the one Cloud Control record that still reaches `DeleteResource`: a LIVE
 * read replica under a `Snapshot` policy (go-to-k/cdkd#6047; every
 * `Delete`-policy record goes to `RDSProvider`, which sends the value). Such
 * a replica is deleted without a final snapshot, as CloudFormation's handler
 * deletes it, and a replica with a backup retention period has automated
 * backups of its own, which the handler keeps for a declared `false` and
 * Cloud Control's identifier-only request lets AWS remove.
 *
 * Only `false` is forwarded: `true` is AWS's default, so a record declaring
 * it keeps the Cloud Control delete and makes no extra call.
 *
 * `run` re-reads the instance first, as the handler does: anything but a
 * live replica outside a cluster (a cluster member has no automated backups
 * of its own; a replica promoted since, or an instance some other path sent
 * here, would get the handler's final snapshot) answers `use-cloud-control`,
 * so the snapshot decision stays the handler's and is never skipped here.
 */
export const rdsDbInstanceKeepAutomatedBackups: DirectDelete = {
  applies: (properties) => {
    const value = properties?.['DeleteAutomatedBackups'];
    return value === false || (typeof value === 'string' && value.trim().toLowerCase() === 'false');
  },
  run: async ({ region, physicalId, logger }) => {
    const { RDSClient, DeleteDBInstanceCommand, DescribeDBInstancesCommand } =
      await import('@aws-sdk/client-rds');
    const { isLiveReadReplica } = await import('../../providers/rds/read-replica.js');
    const client = new RDSClient({ ...ambientClientDefaults(), region });
    const describe = async () => {
      const response = await client.send(
        new DescribeDBInstancesCommand({ DBInstanceIdentifier: physicalId })
      );
      return response.DBInstances?.[0];
    };
    /** The instance's status, `undefined` once gone. */
    const status = () =>
      statusOrGone(async () => {
        const instance = await describe();
        return instance === undefined ? undefined : { status: instance.DBInstanceStatus };
      }, ['DBInstanceNotFoundFault']);
    try {
      let live;
      try {
        live = await describe();
      } catch (error) {
        // Gone already, or unreadable: the Cloud Control delete decides, with
        // its region-checked already-deleted arm.
        if (isNamed(error, 'DBInstanceNotFoundFault')) return 'use-cloud-control';
        throw error;
      }
      if (!isLiveReadReplica(live) || (live?.DBClusterIdentifier ?? '') !== '') {
        return 'use-cloud-control';
      }
      await deleteThenWaitGone({
        what: `RDS DB instance ${physicalId}`,
        resourceType: 'AWS::RDS::DBInstance',
        logger,
        remove: () =>
          client.send(
            new DeleteDBInstanceCommand({
              DBInstanceIdentifier: physicalId,
              SkipFinalSnapshot: true,
              DeleteAutomatedBackups: false,
            })
          ),
        status,
      });
      return undefined;
    } finally {
      client.destroy();
    }
  },
};
