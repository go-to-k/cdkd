import type { KinesisStreamProvider } from '../kinesis-provider.js';
import { DescribeStreamSummaryCommand, ResourceNotFoundException } from '@aws-sdk/client-kinesis';
import type { ResourceNotFound, ResourceIdentityVerdict } from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { isStreamName } from './shared.js';

export async function isSameResource(
  this: KinesisStreamProvider,
  journaledPhysicalId: string,
  record: { physicalId: string },
  _resourceType: string,
  context: { expectedRegion: string }
): Promise<ResourceIdentityVerdict> {
  if (!isStreamName(journaledPhysicalId) || !isStreamName(record.physicalId)) return 'unknown';
  if (journaledPhysicalId === record.physicalId) return 'same';
  const clientRegion = await this.getClient().config.region();
  if (clientRegion !== context.expectedRegion) return 'unknown';
  const recordArn = await this.readStreamArnIfExists(record.physicalId);
  if (recordArn === undefined) return 'unknown';
  const journaledArn = await this.readStreamArnIfExists(journaledPhysicalId);
  if (journaledArn === undefined) return 'different';
  return journaledArn === recordArn ? 'same' : 'different';
}

export async function resourceIdentity(
  this: KinesisStreamProvider,
  physicalId: string,
  _resourceType: string,
  context: { expectedRegion: string }
): Promise<string | ResourceNotFound | undefined> {
  if (!isStreamName(physicalId)) return undefined;
  const clientRegion = await this.getClient().config.region();
  if (clientRegion !== context.expectedRegion) return undefined;
  let response;
  try {
    response = await this.getClient().send(
      new DescribeStreamSummaryCommand({ StreamName: physicalId })
    );
  } catch (error) {
    if (error instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
    throw error;
  }
  const arn = response.StreamDescriptionSummary?.StreamARN;
  const created = response.StreamDescriptionSummary?.StreamCreationTimestamp;
  if (typeof arn !== 'string' || arn === '') return undefined;
  if (!(created instanceof Date) || Number.isNaN(created.getTime())) return undefined;
  return `${arn}@${created.getTime()}`;
}
