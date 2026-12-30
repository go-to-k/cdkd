import type { FirehoseProvider } from '../firehose-provider.js';
import {
  DescribeDeliveryStreamCommand,
  ListTagsForDeliveryStreamCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-firehose';
import { normalizeAwsTagsToCfn, resolveExplicitPhysicalId } from '../../import-helpers.js';
import type {
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { ENCRYPTION_KEY, liveEncryptionAsCfn } from './shared.js';
import {
  mapS3DescriptionToCfn,
  mapExtendedS3DescriptionToCfn,
  mapNonS3DestinationToCfn,
  mapRedshiftDescriptionToCfn,
  mapMskSourceDescriptionToCfn,
  mapIcebergDescriptionToCfn,
  mapHttpEndpointDescriptionToCfn,
} from './describe-to-cfn.js';
import { underDeclaredKeys } from '../../readback-key-aliases.js';
import { SNOWFLAKE_KEY, mapSnowflakeDescriptionToCfn } from './snowflake.js';
import { rethrowIfThrottled } from '../../../deployment/guard-read-retry.js';
import { errorNamed, readAbsenceInRegion } from '../../resource-absence.js';
import { readCopyIdentityInRegion } from '../../recreated-copy-identity.js';
import { identityTimestamp } from '../../../deployment/recorded-identity-attributes.js';

export async function unsettledInTransition(
  this: FirehoseProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string,
  names: ReadonlySet<string>
): Promise<ReadonlySet<string>> {
  if (!names.has(ENCRYPTION_KEY)) return new Set();
  try {
    const resp = await this.getClient().send(
      new DescribeDeliveryStreamCommand({ DeliveryStreamName: physicalId })
    );
    const status = resp.DeliveryStreamDescription?.DeliveryStreamEncryptionConfiguration?.Status;
    return status === 'ENABLING' || status === 'DISABLING' ? new Set([ENCRYPTION_KEY]) : new Set();
  } catch (error) {
    rethrowIfThrottled(error);
    return new Set([ENCRYPTION_KEY]);
  }
}

export async function readCurrentState(
  this: FirehoseProvider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let desc;
  try {
    const resp = await this.getClient().send(
      new DescribeDeliveryStreamCommand({ DeliveryStreamName: physicalId })
    );
    desc = resp.DeliveryStreamDescription;
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!desc) return undefined;

  const result: Record<string, unknown> = {};
  if (desc.DeliveryStreamName !== undefined) {
    result['DeliveryStreamName'] = desc.DeliveryStreamName;
  }
  if (desc.DeliveryStreamType !== undefined) {
    result['DeliveryStreamType'] = desc.DeliveryStreamType;
  }

  if (desc.Source?.KinesisStreamSourceDescription) {
    const src = desc.Source.KinesisStreamSourceDescription;
    const srcOut: Record<string, unknown> = {};
    if (src.KinesisStreamARN !== undefined) srcOut['KinesisStreamARN'] = src.KinesisStreamARN;
    if (src.RoleARN !== undefined) srcOut['RoleARN'] = src.RoleARN;
    if (Object.keys(srcOut).length > 0) {
      result['KinesisStreamSourceConfiguration'] = srcOut;
    }
  }
  const directPut = desc.Source?.DirectPutSourceDescription;
  if (directPut?.ThroughputHintInMBs !== undefined) {
    result['DirectPutSourceConfiguration'] = {
      ThroughputHintInMBs: directPut.ThroughputHintInMBs,
    };
  }

  const msk = desc.Source?.MSKSourceDescription;
  if (msk) {
    result['MSKSourceConfiguration'] = mapMskSourceDescriptionToCfn(
      msk,
      properties?.['MSKSourceConfiguration']
    );
  }

  // AWS describes every S3 stream with both legacy and ExtendedS3 descriptions, so the ExtendedS3
  // branch must come first.
  const dest = desc.Destinations?.[0];
  if (dest?.ExtendedS3DestinationDescription) {
    result['ExtendedS3DestinationConfiguration'] = mapExtendedS3DescriptionToCfn(
      dest.ExtendedS3DestinationDescription as unknown as Record<string, unknown>
    );
  } else if (dest?.IcebergDestinationDescription) {
    // Must stay ahead of the legacy S3 branch.
    result['IcebergDestinationConfiguration'] = mapIcebergDescriptionToCfn(
      dest.IcebergDestinationDescription as unknown as Record<string, unknown>
    );
  } else if (dest?.S3DestinationDescription) {
    result['S3DestinationConfiguration'] = mapS3DescriptionToCfn(
      dest.S3DestinationDescription as unknown as Record<string, unknown>
    );
  } else if (dest?.RedshiftDestinationDescription) {
    result['RedshiftDestinationConfiguration'] = mapRedshiftDescriptionToCfn(
      dest.RedshiftDestinationDescription as unknown as Record<string, unknown>
    );
  } else if (dest?.ElasticsearchDestinationDescription) {
    result['ElasticsearchDestinationConfiguration'] = mapNonS3DestinationToCfn(
      dest.ElasticsearchDestinationDescription as unknown as Record<string, unknown>
    );
  } else if (dest?.AmazonopensearchserviceDestinationDescription) {
    result['AmazonopensearchserviceDestinationConfiguration'] = mapNonS3DestinationToCfn(
      dest.AmazonopensearchserviceDestinationDescription as unknown as Record<string, unknown>
    );
  } else if (dest?.AmazonOpenSearchServerlessDestinationDescription) {
    result['AmazonOpenSearchServerlessDestinationConfiguration'] = mapNonS3DestinationToCfn(
      dest.AmazonOpenSearchServerlessDestinationDescription as unknown as Record<string, unknown>
    );
  } else if (dest?.SplunkDestinationDescription) {
    result['SplunkDestinationConfiguration'] = mapNonS3DestinationToCfn(
      dest.SplunkDestinationDescription as unknown as Record<string, unknown>
    );
  } else if (dest?.HttpEndpointDestinationDescription) {
    result['HttpEndpointDestinationConfiguration'] = mapHttpEndpointDescriptionToCfn(
      dest.HttpEndpointDestinationDescription as unknown as Record<string, unknown>
    );
  } else if (dest?.SnowflakeDestinationDescription) {
    result[SNOWFLAKE_KEY] = mapSnowflakeDescriptionToCfn(
      dest.SnowflakeDestinationDescription as unknown as Record<string, unknown>
    );
  }

  result['DeliveryStreamEncryptionConfigurationInput'] = liveEncryptionAsCfn(
    desc.DeliveryStreamEncryptionConfiguration
  );

  // A failed tag read must throw: `[]` would report every tag removed, and omitting Tags would
  // skip the comparison.
  try {
    const tagsResp = await this.getClient().send(
      new ListTagsForDeliveryStreamCommand({ DeliveryStreamName: physicalId })
    );
    result['Tags'] = normalizeAwsTagsToCfn(tagsResp.Tags);
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }

  return underDeclaredKeys(resourceType, properties, result);
}

export function getDriftUnknownPaths(this: FirehoseProvider): string[] {
  return [
    'RedshiftDestinationConfiguration.Password',
    'HttpEndpointDestinationConfiguration.EndpointConfiguration.AccessKey',
  ];
}

export async function importImpl(
  this: FirehoseProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'DeliveryStreamName');
  if (explicit) {
    try {
      await this.getClient().send(
        new DescribeDeliveryStreamCommand({ DeliveryStreamName: explicit })
      );
      return { physicalId: explicit, attributes: {} };
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return null;
      throw err;
    }
  }

  // No `aws:cdk:path` tag walk: AWS rejects `aws:`-prefixed tag writes, so the tag never exists.
  return null;
}

export function readResourceAbsence(
  this: FirehoseProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
): Promise<boolean | undefined> {
  if (
    resourceType !== 'AWS::KinesisFirehose::DeliveryStream' ||
    !physicalId ||
    physicalId.startsWith('arn:')
  ) {
    return Promise.resolve(undefined);
  }
  const client = this.getClient();
  return readAbsenceInRegion(
    client,
    context.expectedRegion,
    async () => {
      const resp = await client.send(
        new DescribeDeliveryStreamCommand({ DeliveryStreamName: physicalId })
      );
      return resp.DeliveryStreamDescription?.DeliveryStreamName === physicalId ? false : undefined;
    },
    (error) => errorNamed(error, 'ResourceNotFoundException')
  );
}

export function recreatedCopyIdentity(
  this: FirehoseProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string; signal?: AbortSignal }
): Promise<string | ResourceNotFound | undefined> {
  if (
    resourceType !== 'AWS::KinesisFirehose::DeliveryStream' ||
    !physicalId ||
    physicalId.startsWith('arn:')
  ) {
    return Promise.resolve(undefined);
  }
  const client = this.getClient();
  return readCopyIdentityInRegion(
    client,
    context,
    async (options) => {
      const resp = await client.send(
        new DescribeDeliveryStreamCommand({ DeliveryStreamName: physicalId }),
        options
      );
      const stream = resp.DeliveryStreamDescription;
      return stream?.DeliveryStreamName === physicalId
        ? identityTimestamp(stream.CreateTimestamp)
        : undefined;
    },
    (error) => errorNamed(error, 'ResourceNotFoundException')
  );
}
