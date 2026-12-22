import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { deleteThenWaitGone, isNamed, statusOrGone } from './direct-delete-wait.js';
import type { DirectDelete } from '../write-only-delete-parameters.js';

/**
 * Non-live-replica or cluster member returns use-cloud-control so the handler's final snapshot is
 * never skipped.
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
