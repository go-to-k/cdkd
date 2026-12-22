import { DescribeDBInstancesCommand, RDSClient } from '@aws-sdk/client-rds';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';

export async function readDbInstanceAvailabilityZone(
  identifier: string,
  region: string,
  client?: RDSClient
): Promise<string | undefined> {
  const owned = client === undefined;
  const rds = client ?? new RDSClient({ ...ambientClientDefaults(), region });
  try {
    const response = await rds.send(
      new DescribeDBInstancesCommand({ DBInstanceIdentifier: identifier })
    );
    const instance = response.DBInstances?.[0];
    // RDS stores identifiers lower-cased and matches them case-insensitively.
    if (instance?.DBInstanceIdentifier?.toLowerCase() !== identifier.toLowerCase()) {
      return undefined;
    }
    const zone = instance.AvailabilityZone;
    return typeof zone === 'string' && zone !== '' ? zone : undefined;
  } finally {
    if (owned) rds.destroy();
  }
}
