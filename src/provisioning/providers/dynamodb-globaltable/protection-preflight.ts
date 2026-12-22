import {
  DescribeTableCommand,
  ResourceNotFoundException,
  type TableDescription,
} from '@aws-sdk/client-dynamodb';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { isThrottlingError, isTransientServerError } from '../../../deployment/retryable-errors.js';
import { isInterruptedWaitError } from '../../interrupt-watch.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { SecretMasker } from '../../../types/resource.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';

/**
 * Run before delete()'s first write. ReplicaDescription has no DeletionProtectionEnabled, so read
 * each replica in its own region.
 */
export async function protectedRegionsBeforeDelete(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  localRegion: string,
  table: TableDescription | undefined,
  maskSecrets: SecretMasker
): Promise<string[]> {
  const shownTable = maskSecrets(tableName);
  const found: string[] = [];
  if (table?.DeletionProtectionEnabled === true) found.push(localRegion);
  for (const replica of table?.Replicas ?? []) {
    const region = replica.RegionName;
    if (!region || region === localRegion) continue;
    try {
      const regional = await this.getRegionalClient(region).send(
        new DescribeTableCommand({ TableName: tableName })
      );
      if (regional.Table?.DeletionProtectionEnabled === true) found.push(region);
    } catch (readError) {
      if (isInterruptedWaitError(readError)) throw readError;
      if (readError instanceof ResourceNotFoundException) continue;
      if (isThrottlingError(readError) || isTransientServerError(readError)) throw readError;
      this.logger.warn(
        maskSecrets(
          safeMsg`Could not read DeletionProtectionEnabled on the ${region} replica of ${shownTable} ` +
            `before delete (${describeAwsFailure(readError).summary}); proceeding. If that replica is ` +
            `protected, AWS refuses its removal after the replicas before it are dropped.`
        )
      );
      this.logger.debug(maskSecrets(describeAwsFailure(readError).detail));
    }
  }
  return found;
}

/** Must avoid every phrase the already-deleted classifiers match: the table still exists. */
export function protectedDeleteMessage(
  logicalId: string,
  shownTable: string,
  regions: readonly string[],
  stackDestroy: boolean,
  alreadyDropped: readonly string[]
): string {
  const changed =
    alreadyDropped.length === 0
      ? 'cdkd changed nothing, so no replica was dropped.'
      : safeMsg`cdkd changed nothing on this attempt; an earlier attempt already dropped the replica in ${alreadyDropped.join(', ')}.`;
  const remedy = stackDestroy
    ? 'Re-run the destroy with --remove-protection, or turn deletion protection off first.'
    : 'Turn deletion protection off in those regions, or pass --remove-protection where the command takes it, then retry.';
  return (
    safeMsg`DynamoDB GlobalTable ${logicalId} (${shownTable}) has deletion protection enabled in ${regions.join(', ')}; ` +
    `${changed} ${remedy}`
  );
}
