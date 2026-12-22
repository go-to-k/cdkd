import { UpdateTableCommand, type TableDescription } from '@aws-sdk/client-dynamodb';
import { injectiveKey } from '../../../state/record-keys.js';
import type { SecretMasker } from '../../../types/resource.js';
import { markUnsettled } from './projection.js';
import { declaredCrossRegions, STREAM_SPECIFICATION_KEY } from './capacity.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';

/** Run after the replica diff. A replicated table keeps its stream: DynamoDB refuses to disable it. */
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
