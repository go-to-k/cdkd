import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { isThrottlingError, isTransientServerError } from '../../../deployment/retryable-errors.js';

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export async function liveGlobalClusterOf(input: {
  region: string;
  physicalId: string;
  logicalId: string;
  logger: { warn(message: string): void };
}): Promise<string | null | undefined> {
  const { region, physicalId, logicalId, logger } = input;
  const { RDSClient, DescribeGlobalClustersCommand } = await import('@aws-sdk/client-rds');
  const client = new RDSClient({ ...ambientClientDefaults(), region });
  // Match this region only: global member lists hold every region's ARN; RDS cluster ids are
  // case-insensitive.
  const ownArn = new RegExp(
    `^arn:[^:]+:rds:${region}:[^:]*:cluster:${escapeRegExp(physicalId)}$`,
    'i'
  );
  try {
    let marker: string | undefined;
    do {
      const page = await client.send(new DescribeGlobalClustersCommand({ Marker: marker }));
      for (const global of page.GlobalClusters ?? []) {
        const member = global.GlobalClusterMembers?.some((m) => ownArn.test(m.DBClusterArn ?? ''));
        if (member && global.GlobalClusterIdentifier) return global.GlobalClusterIdentifier;
      }
      marker = page.Marker;
    } while (marker);
    return null;
  } catch (error) {
    // Retry throttles/5xx: falling back to Cloud Control removes backups the template keeps.
    if (isThrottlingError(error) || isTransientServerError(error)) throw error;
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
