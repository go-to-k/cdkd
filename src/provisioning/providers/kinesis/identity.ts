import type { KinesisStreamProvider } from '../kinesis-provider.js';
import {
  DescribeStreamSummaryCommand,
  ResourceNotFoundException,
  type StreamDescriptionSummary,
} from '@aws-sdk/client-kinesis';
import { identityTimestamp } from '../../../deployment/recorded-identity-attributes.js';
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

async function describeSummary(
  this: KinesisStreamProvider,
  physicalId: string,
  context: { expectedRegion: string }
): Promise<StreamDescriptionSummary | ResourceNotFound | undefined> {
  if (!isStreamName(physicalId)) return undefined;
  const clientRegion = await this.getClient().config.region();
  if (clientRegion !== context.expectedRegion) return undefined;
  try {
    const response = await this.getClient().send(
      new DescribeStreamSummaryCommand({ StreamName: physicalId })
    );
    return response.StreamDescriptionSummary;
  } catch (error) {
    if (error instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
    throw error;
  }
}

export async function resourceIdentity(
  this: KinesisStreamProvider,
  physicalId: string,
  _resourceType: string,
  context: { expectedRegion: string }
): Promise<string | ResourceNotFound | undefined> {
  const summary = await describeSummary.call(this, physicalId, context);
  if (summary === undefined || summary === RESOURCE_NOT_FOUND) return summary;
  const arn = summary.StreamARN;
  const created = summary.StreamCreationTimestamp;
  if (typeof arn !== 'string' || arn === '') return undefined;
  if (!(created instanceof Date) || Number.isNaN(created.getTime())) return undefined;
  return `${arn}@${created.getTime()}`;
}

export async function recreatedCopyIdentity(
  this: KinesisStreamProvider,
  physicalId: string,
  _resourceType: string,
  context: { expectedRegion: string }
): Promise<string | ResourceNotFound | undefined> {
  const summary = await describeSummary.call(this, physicalId, context);
  if (summary === undefined || summary === RESOURCE_NOT_FOUND) return summary;
  return identityTimestamp(summary.StreamCreationTimestamp);
}
