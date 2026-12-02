import { UpdateTableCommand, type TableDescription } from '@aws-sdk/client-dynamodb';
import { injectiveKey } from '../../../state/record-keys.js';
import type { SecretMasker } from '../../../types/resource.js';
import { markUnsettled } from './projection.js';
import { declaredCrossRegions, STREAM_SPECIFICATION_KEY } from './capacity.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';

/**
 * go-to-k/cdkd#7538: a `StreamSpecification` the desired bag no longer
 * declares disables the live stream, as CloudFormation does on a one-replica
 * table (CloudFormation A/B, us-east-1, 2026-12-02: the stream was disabled).
 *
 * A table that keeps another region keeps it, whatever its
 * `MultiRegionConsistency`. CloudFormation refuses that removal
 * ("You must specify StreamSpecification for a global table") and DynamoDB
 * refuses the disable ("Disabling Stream is not allowed for a Global Table
 * replica"), both measured on a two-region table the same day. cdkd cannot
 * refuse it the same way: the record carries the stream `create()` implies
 * for a replicated table (#1723) whether or not the template declared one,
 * so the two cannot be told apart, and the diff folds the implied stream in
 * (`canonicalizeDesiredProperties`).
 *
 * Runs after the replica diff, so a deploy that drops the last other region
 * in the same edit (a `TableV2` losing its replicas drops the stream with
 * them) disables the stream once the table is single-region. `live` is the
 * `DescribeTable` the update made first: the replica diff never moves the
 * stream, so it costs no call.
 *
 * @returns whether the stream was disabled.
 */
export async function disableRemovedStream(
  this: DynamoDBGlobalTableProvider,
  scope: {
    properties: Record<string, unknown>;
    previousProperties: Record<string, unknown>;
    physicalId: string;
    logicalId: string;
    currentRegion: string;
    live: TableDescription | undefined;
    maskSecrets: SecretMasker;
    debug: (message: string) => void;
    warn: (message: string) => void;
  }
): Promise<boolean> {
  const { properties, previousProperties, physicalId, logicalId, currentRegion, maskSecrets } =
    scope;
  if (properties[STREAM_SPECIFICATION_KEY] != null) return false;
  if (previousProperties[STREAM_SPECIFICATION_KEY] == null) return false;
  if (declaredCrossRegions(properties, currentRegion).length > 0) return false;
  if (scope.live?.StreamSpecification?.StreamEnabled !== true) return false;
  // A live replica this update does not remove (added out of band, or one the
  // record lags) keeps the table replicated, and DynamoDB refuses the disable.
  const removedRegions = new Set(
    declaredCrossRegions(previousProperties, currentRegion).filter(
      (region) => !declaredCrossRegions(properties, currentRegion).includes(region)
    )
  );
  const staying = (scope.live?.Replicas ?? [])
    .map((replica) => replica.RegionName)
    .filter(
      (region): region is string =>
        typeof region === 'string' && region !== currentRegion && !removedRegions.has(region)
    );
  if (staying.length > 0) {
    scope.warn(
      `AWS::DynamoDB::GlobalTable ${logicalId}: StreamSpecification was removed, but the table ` +
        `still has a replica in ${staying.join(', ')} that this update does not remove, and ` +
        `DynamoDB keeps a global table's stream; the stream is left enabled.`
    );
    return false;
  }
  markUnsettled(STREAM_SPECIFICATION_KEY);
  await this.dynamoDBClient.send(
    new UpdateTableCommand({ TableName: physicalId, StreamSpecification: { StreamEnabled: false } })
  );
  await this.waitForTableActiveAfterUpdate(
    physicalId,
    logicalId,
    undefined,
    undefined,
    maskSecrets
  );
  this.attributeCache.delete(injectiveKey(physicalId, 'StreamArn'));
  scope.debug(
    `Disabled the DynamoDB stream of ${maskSecrets(physicalId)} (StreamSpecification removed)`
  );
  return true;
}
