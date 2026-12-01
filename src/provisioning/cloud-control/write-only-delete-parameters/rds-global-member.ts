import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';

/**
 * go-to-k/cdkd#7547: the global cluster an `AWS::RDS::DBCluster` belongs to,
 * read live, for a record whose `GlobalClusterIdentifier` is not a string (an
 * unresolved intrinsic an import recorded) but which declares
 * `DeleteAutomatedBackups: false`.
 *
 * Such a record used to stay on Cloud Control, whose handler removes the
 * cluster from its global cluster but drops the write-only
 * `DeleteAutomatedBackups`, so the cluster's automated backups were removed
 * against the template. With the membership read here, `RDSProvider` detaches
 * the cluster by name and sends the value, as it does for a string id.
 *
 * Answers the global cluster's identifier, `null` when the cluster is a member
 * of none (nothing to detach), or `undefined` when the read failed (warned):
 * the caller then keeps the Cloud Control delete. One paginated
 * `DescribeGlobalClusters`, only for this record shape.
 */
export async function liveGlobalClusterOf(input: {
  region: string;
  physicalId: string;
  logicalId: string;
  logger: { warn(message: string): void };
}): Promise<string | null | undefined> {
  const { region, physicalId, logicalId, logger } = input;
  const { RDSClient, DescribeGlobalClustersCommand } = await import('@aws-sdk/client-rds');
  const client = new RDSClient({ ...ambientClientDefaults(), region });
  const suffix = `:cluster:${physicalId}`;
  try {
    let marker: string | undefined;
    do {
      const page = await client.send(new DescribeGlobalClustersCommand({ Marker: marker }));
      for (const global of page.GlobalClusters ?? []) {
        const member = global.GlobalClusterMembers?.some((m) => m.DBClusterArn?.endsWith(suffix));
        if (member && global.GlobalClusterIdentifier) return global.GlobalClusterIdentifier;
      }
      marker = page.Marker;
    } while (marker);
    return null;
  } catch (error) {
    logger.warn(
      safeMsg`Could not read which global cluster ${logicalId} belongs to ` +
        safeMsg`(${describeAwsFailure(error).summary}), so its declared DeleteAutomatedBackups ` +
        `cannot be sent: it is deleted through Cloud Control, which removes its automated backups.`
    );
    return undefined;
  } finally {
    client.destroy();
  }
}
