import type { FirehoseProvider } from '../firehose-provider.js';
import {
  CreateDeliveryStreamCommand,
  InvalidKMSResourceException,
  type CreateDeliveryStreamCommandInput,
  type S3DestinationConfiguration,
  type Tag,
  type HttpEndpointDestinationConfiguration,
  type RedshiftDestinationConfiguration,
  type ElasticsearchDestinationConfiguration,
  type AmazonopensearchserviceDestinationConfiguration,
  type SplunkDestinationConfiguration,
  type AmazonOpenSearchServerlessDestinationConfiguration,
  type DeliveryStreamEncryptionConfigurationInput,
  type MSKSourceConfiguration,
} from '@aws-sdk/client-firehose';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { CreateContext, ResourceCreateResult } from '../../../types/resource.js';
import { continueAfterDeadline } from '../../../deployment/resource-deadline.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { generatedNameFor } from '../../resource-name.js';
import { isReadableTagList } from './shared.js';
import { mapMskSourceConfiguration } from './describe-to-cfn.js';

/** Must make no AWS call: a replacement runs this before deleting the old stream. */
export function createPreflight(
  this: FirehoseProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): { mskSource: MSKSourceConfiguration | undefined } {
  if (!isReadableTagList(properties['Tags'])) {
    throw markNonRetryable(
      new ProvisioningError(
        `Tags of Firehose delivery stream ${logicalId} is not a list of tags with a Key — the ` +
          `delivery stream was not created`,
        resourceType,
        logicalId
      )
    );
  }

  const mskSource =
    properties['MSKSourceConfiguration'] === undefined
      ? undefined
      : mapMskSourceConfiguration(
          properties['MSKSourceConfiguration'] as Record<string, unknown>,
          maskerOrIdentity(context?.maskSecrets),
          resourceType,
          logicalId
        );
  return { mskSource };
}

/**
 * A create refused over its KMS key still leaves the stream, in CREATING_FAILED. AWS checks the
 * name first (ResourceInUseException), so after a KMS refusal a failed stream of that name is this
 * call's own. Answers whether it is known to be still there.
 */
async function removeRefusedStream(
  this: FirehoseProvider,
  error: unknown,
  logicalId: string,
  streamName: string,
  resourceType: string,
  context: CreateContext | undefined
): Promise<boolean> {
  if (!(error instanceof InvalidKMSResourceException)) return false;
  let found = false;
  try {
    const status = await this.readDeliveryStreamStatusForDelete(streamName);
    if (status === undefined) return false;
    if (status !== 'CREATING_FAILED') throw new Error(`its status is ${status}`);
    found = true;
    // Before the delete: a deadline can end this create while it runs.
    reportCreatedResource(logicalId, resourceType, streamName);
    await this.delete(logicalId, streamName, resourceType, undefined, {
      ...(context?.maskSecrets !== undefined && { maskSecrets: context.maskSecrets }),
    });
    // The delete's own wait ends quietly at its cap.
    const left = await this.readDeliveryStreamStatusForDelete(streamName);
    if (left !== undefined) throw new Error(`its status is still ${left}`);
    retractCreatedResource(logicalId, resourceType, streamName);
    return false;
  } catch (cleanupError) {
    // A create sent again would be refused over the name, which hides the KMS error.
    markNonRetryable(error);
    const mask = maskerOrIdentity(context?.maskSecrets);
    this.logger.warn(
      mask(
        safeMsg`Firehose delivery stream ${logicalId}: AWS refused its KMS key and may have kept the stream ${streamName}, which cdkd could not remove (${describeAwsFailure(cleanupError).summary}). Delete it before the next deploy if it is still there`
      )
    );
    return found;
  }
}

export async function create(
  this: FirehoseProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating Firehose delivery stream ${logicalId}`);

  const deliveryStreamName = properties['DeliveryStreamName'] as string | undefined;
  const deliveryStreamType =
    (properties['DeliveryStreamType'] as string | undefined) || 'DirectPut';

  const { mskSource } = createPreflight.call(this, logicalId, resourceType, properties, context);

  // Set only once CreateDeliveryStream returns, so a later failure can name the created stream for
  // rollback.
  let createdStreamName: string | undefined;
  try {
    const input: CreateDeliveryStreamCommandInput = {
      DeliveryStreamName:
        deliveryStreamName || generatedNameFor('AWS::KinesisFirehose::DeliveryStream', logicalId),
      DeliveryStreamType:
        deliveryStreamType as CreateDeliveryStreamCommandInput['DeliveryStreamType'],
    };

    if (mskSource !== undefined) input.MSKSourceConfiguration = mskSource;

    if (properties['S3DestinationConfiguration']) {
      const s3Config = properties['S3DestinationConfiguration'] as Record<string, unknown>;
      input.S3DestinationConfiguration = this.mapS3DestinationConfiguration(s3Config);
    }

    if (properties['ExtendedS3DestinationConfiguration']) {
      const extS3Config = properties['ExtendedS3DestinationConfiguration'] as Record<
        string,
        unknown
      >;
      input.ExtendedS3DestinationConfiguration =
        this.mapExtendedS3DestinationConfiguration(extS3Config);
    }

    if (properties['KinesisStreamSourceConfiguration']) {
      const kinesisConfig = properties['KinesisStreamSourceConfiguration'] as Record<
        string,
        unknown
      >;
      input.KinesisStreamSourceConfiguration = {
        KinesisStreamARN: (kinesisConfig['KinesisStreamArn'] ||
          kinesisConfig['KinesisStreamARN']) as string,
        RoleARN: (kinesisConfig['RoleArn'] || kinesisConfig['RoleARN']) as string,
      };
    }

    if (properties['DirectPutSourceConfiguration'] !== undefined) {
      const directPut = properties['DirectPutSourceConfiguration'] as Record<string, unknown>;
      input.DirectPutSourceConfiguration = {
        ThroughputHintInMBs: directPut['ThroughputHintInMBs'] as number,
      };
    }

    if (properties['HttpEndpointDestinationConfiguration']) {
      const httpConfig = properties['HttpEndpointDestinationConfiguration'] as Record<
        string,
        unknown
      >;
      const endpointConfig = httpConfig['EndpointConfiguration'] as
        | Record<string, unknown>
        | undefined;
      input.HttpEndpointDestinationConfiguration = {
        EndpointConfiguration: endpointConfig
          ? {
              Url: endpointConfig['Url'] as string,
              Name: endpointConfig['Name'] as string | undefined,
              AccessKey: endpointConfig['AccessKey'] as string | undefined,
            }
          : undefined,
        RoleARN: (httpConfig['RoleArn'] || httpConfig['RoleARN']) as string | undefined,
        BufferingHints: httpConfig['BufferingHints'] as
          | HttpEndpointDestinationConfiguration['BufferingHints']
          | undefined,
        CloudWatchLoggingOptions: httpConfig['CloudWatchLoggingOptions'] as
          | HttpEndpointDestinationConfiguration['CloudWatchLoggingOptions']
          | undefined,
        RequestConfiguration: httpConfig['RequestConfiguration'] as
          | HttpEndpointDestinationConfiguration['RequestConfiguration']
          | undefined,
        ProcessingConfiguration: httpConfig['ProcessingConfiguration'] as
          | HttpEndpointDestinationConfiguration['ProcessingConfiguration']
          | undefined,
        RetryOptions: httpConfig['RetryOptions'] as
          | HttpEndpointDestinationConfiguration['RetryOptions']
          | undefined,
        S3BackupMode: httpConfig['S3BackupMode'] as string | undefined,
        S3Configuration: httpConfig['S3Configuration']
          ? this.mapS3DestinationConfiguration(
              httpConfig['S3Configuration'] as Record<string, unknown>
            )
          : undefined,
        SecretsManagerConfiguration: httpConfig['SecretsManagerConfiguration'] as
          | HttpEndpointDestinationConfiguration['SecretsManagerConfiguration']
          | undefined,
      } as HttpEndpointDestinationConfiguration;
    }

    if (properties['RedshiftDestinationConfiguration']) {
      const rsConfig = properties['RedshiftDestinationConfiguration'] as Record<string, unknown>;
      input.RedshiftDestinationConfiguration = {
        ClusterJDBCURL: rsConfig['ClusterJDBCURL'] as string,
        RoleARN: (rsConfig['RoleArn'] || rsConfig['RoleARN']) as string,
        CopyCommand: rsConfig['CopyCommand'] as RedshiftDestinationConfiguration['CopyCommand'],
        Username: rsConfig['Username'] as string | undefined,
        Password: rsConfig['Password'] as string | undefined,
        S3Configuration: rsConfig['S3Configuration']
          ? this.mapS3DestinationConfiguration(
              rsConfig['S3Configuration'] as Record<string, unknown>
            )
          : (undefined as unknown as S3DestinationConfiguration),
        CloudWatchLoggingOptions: rsConfig['CloudWatchLoggingOptions'] as
          | RedshiftDestinationConfiguration['CloudWatchLoggingOptions']
          | undefined,
        ProcessingConfiguration: rsConfig['ProcessingConfiguration'] as
          | RedshiftDestinationConfiguration['ProcessingConfiguration']
          | undefined,
        RetryOptions: rsConfig['RetryOptions'] as
          | RedshiftDestinationConfiguration['RetryOptions']
          | undefined,
        S3BackupMode: rsConfig['S3BackupMode'] as string | undefined,
        S3BackupConfiguration: rsConfig['S3BackupConfiguration']
          ? this.mapS3DestinationConfiguration(
              rsConfig['S3BackupConfiguration'] as Record<string, unknown>
            )
          : undefined,
        SecretsManagerConfiguration: rsConfig['SecretsManagerConfiguration'] as
          | RedshiftDestinationConfiguration['SecretsManagerConfiguration']
          | undefined,
      } as RedshiftDestinationConfiguration;
    }

    if (properties['ElasticsearchDestinationConfiguration']) {
      const esConfig = properties['ElasticsearchDestinationConfiguration'] as Record<
        string,
        unknown
      >;
      input.ElasticsearchDestinationConfiguration = {
        DomainARN: (esConfig['DomainArn'] || esConfig['DomainARN']) as string | undefined,
        ClusterEndpoint: esConfig['ClusterEndpoint'] as string | undefined,
        IndexName: esConfig['IndexName'] as string,
        TypeName: esConfig['TypeName'] as string | undefined,
        IndexRotationPeriod: esConfig['IndexRotationPeriod'] as string | undefined,
        RoleARN: (esConfig['RoleArn'] || esConfig['RoleARN']) as string,
        BufferingHints: esConfig['BufferingHints'] as
          | ElasticsearchDestinationConfiguration['BufferingHints']
          | undefined,
        RetryOptions: esConfig['RetryOptions'] as
          | ElasticsearchDestinationConfiguration['RetryOptions']
          | undefined,
        S3BackupMode: esConfig['S3BackupMode'] as string | undefined,
        S3Configuration: esConfig['S3Configuration']
          ? this.mapS3DestinationConfiguration(
              esConfig['S3Configuration'] as Record<string, unknown>
            )
          : (undefined as unknown as S3DestinationConfiguration),
        CloudWatchLoggingOptions: esConfig['CloudWatchLoggingOptions'] as
          | ElasticsearchDestinationConfiguration['CloudWatchLoggingOptions']
          | undefined,
        ProcessingConfiguration: esConfig['ProcessingConfiguration'] as
          | ElasticsearchDestinationConfiguration['ProcessingConfiguration']
          | undefined,
        VpcConfiguration: esConfig['VpcConfiguration'] as
          | ElasticsearchDestinationConfiguration['VpcConfiguration']
          | undefined,
        DocumentIdOptions: esConfig['DocumentIdOptions'] as
          | ElasticsearchDestinationConfiguration['DocumentIdOptions']
          | undefined,
      } as ElasticsearchDestinationConfiguration;
    }

    if (properties['AmazonopensearchserviceDestinationConfiguration']) {
      const aosConfig = properties['AmazonopensearchserviceDestinationConfiguration'] as Record<
        string,
        unknown
      >;
      input.AmazonopensearchserviceDestinationConfiguration = {
        DomainARN: (aosConfig['DomainArn'] || aosConfig['DomainARN']) as string | undefined,
        ClusterEndpoint: aosConfig['ClusterEndpoint'] as string | undefined,
        IndexName: aosConfig['IndexName'] as string,
        TypeName: aosConfig['TypeName'] as string | undefined,
        IndexRotationPeriod: aosConfig['IndexRotationPeriod'] as string | undefined,
        RoleARN: (aosConfig['RoleArn'] || aosConfig['RoleARN']) as string,
        BufferingHints: aosConfig['BufferingHints'] as
          | AmazonopensearchserviceDestinationConfiguration['BufferingHints']
          | undefined,
        RetryOptions: aosConfig['RetryOptions'] as
          | AmazonopensearchserviceDestinationConfiguration['RetryOptions']
          | undefined,
        S3BackupMode: aosConfig['S3BackupMode'] as string | undefined,
        S3Configuration: aosConfig['S3Configuration']
          ? this.mapS3DestinationConfiguration(
              aosConfig['S3Configuration'] as Record<string, unknown>
            )
          : (undefined as unknown as S3DestinationConfiguration),
        CloudWatchLoggingOptions: aosConfig['CloudWatchLoggingOptions'] as
          | AmazonopensearchserviceDestinationConfiguration['CloudWatchLoggingOptions']
          | undefined,
        ProcessingConfiguration: aosConfig['ProcessingConfiguration'] as
          | AmazonopensearchserviceDestinationConfiguration['ProcessingConfiguration']
          | undefined,
        VpcConfiguration: aosConfig['VpcConfiguration'] as
          | AmazonopensearchserviceDestinationConfiguration['VpcConfiguration']
          | undefined,
        DocumentIdOptions: aosConfig['DocumentIdOptions'] as
          | AmazonopensearchserviceDestinationConfiguration['DocumentIdOptions']
          | undefined,
      } as AmazonopensearchserviceDestinationConfiguration;
    }

    if (properties['SplunkDestinationConfiguration']) {
      const splunkConfig = properties['SplunkDestinationConfiguration'] as Record<string, unknown>;
      input.SplunkDestinationConfiguration = {
        HECEndpoint: splunkConfig['HECEndpoint'] as string,
        HECEndpointType: splunkConfig['HECEndpointType'] as string,
        HECToken: splunkConfig['HECToken'] as string,
        HECAcknowledgmentTimeoutInSeconds: splunkConfig['HECAcknowledgmentTimeoutInSeconds'] as
          | number
          | undefined,
        S3BackupMode: splunkConfig['S3BackupMode'] as string | undefined,
        S3Configuration: splunkConfig['S3Configuration']
          ? this.mapS3DestinationConfiguration(
              splunkConfig['S3Configuration'] as Record<string, unknown>
            )
          : (undefined as unknown as S3DestinationConfiguration),
        RetryOptions: splunkConfig['RetryOptions'] as
          | SplunkDestinationConfiguration['RetryOptions']
          | undefined,
        CloudWatchLoggingOptions: splunkConfig['CloudWatchLoggingOptions'] as
          | SplunkDestinationConfiguration['CloudWatchLoggingOptions']
          | undefined,
        ProcessingConfiguration: splunkConfig['ProcessingConfiguration'] as
          | SplunkDestinationConfiguration['ProcessingConfiguration']
          | undefined,
        BufferingHints: splunkConfig['BufferingHints'] as
          | SplunkDestinationConfiguration['BufferingHints']
          | undefined,
        SecretsManagerConfiguration: splunkConfig['SecretsManagerConfiguration'] as
          | SplunkDestinationConfiguration['SecretsManagerConfiguration']
          | undefined,
      } as SplunkDestinationConfiguration;
    }

    if (properties['AmazonOpenSearchServerlessDestinationConfiguration']) {
      const aossConfig = properties['AmazonOpenSearchServerlessDestinationConfiguration'] as Record<
        string,
        unknown
      >;
      input.AmazonOpenSearchServerlessDestinationConfiguration = {
        CollectionEndpoint: aossConfig['CollectionEndpoint'] as string,
        IndexName: aossConfig['IndexName'] as string,
        RoleARN: (aossConfig['RoleArn'] || aossConfig['RoleARN']) as string,
        BufferingHints: aossConfig['BufferingHints'] as
          | AmazonOpenSearchServerlessDestinationConfiguration['BufferingHints']
          | undefined,
        RetryOptions: aossConfig['RetryOptions'] as
          | AmazonOpenSearchServerlessDestinationConfiguration['RetryOptions']
          | undefined,
        S3BackupMode: aossConfig['S3BackupMode'] as string | undefined,
        S3Configuration: aossConfig['S3Configuration']
          ? this.mapS3DestinationConfiguration(
              aossConfig['S3Configuration'] as Record<string, unknown>
            )
          : (undefined as unknown as S3DestinationConfiguration),
        CloudWatchLoggingOptions: aossConfig['CloudWatchLoggingOptions'] as
          | AmazonOpenSearchServerlessDestinationConfiguration['CloudWatchLoggingOptions']
          | undefined,
        ProcessingConfiguration: aossConfig['ProcessingConfiguration'] as
          | AmazonOpenSearchServerlessDestinationConfiguration['ProcessingConfiguration']
          | undefined,
        VpcConfiguration: aossConfig['VpcConfiguration'] as
          | AmazonOpenSearchServerlessDestinationConfiguration['VpcConfiguration']
          | undefined,
      } as AmazonOpenSearchServerlessDestinationConfiguration;
    }

    if (properties['IcebergDestinationConfiguration']) {
      input.IcebergDestinationConfiguration = this.mapIcebergDestinationConfiguration(
        properties['IcebergDestinationConfiguration'] as Record<string, unknown>
      );
    }

    if (properties['DeliveryStreamEncryptionConfigurationInput']) {
      const encConfig = properties['DeliveryStreamEncryptionConfigurationInput'] as Record<
        string,
        unknown
      >;
      input.DeliveryStreamEncryptionConfigurationInput = {
        KeyARN: (encConfig['KeyArn'] || encConfig['KeyARN']) as string | undefined,
        KeyType: encConfig['KeyType'] as
          | DeliveryStreamEncryptionConfigurationInput['KeyType']
          | undefined,
      } as DeliveryStreamEncryptionConfigurationInput;
    }

    const tags = properties['Tags'] as Array<{ Key: string; Value: string }> | undefined;
    if (tags && tags.length > 0) {
      input.Tags = tags.map((t) => ({ Key: t.Key, Value: t.Value })) as Tag[];
    }

    const response = await this.getCreateClient()
      .send(new CreateDeliveryStreamCommand(input))
      .catch(async (error: unknown) => {
        const name = input.DeliveryStreamName!;
        const left = await continueAfterDeadline(() =>
          removeRefusedStream.call(this, error, logicalId, name, resourceType, context)
        );
        if (left) createdStreamName = name;
        throw error;
      });

    const physicalId =
      deliveryStreamName ||
      input.DeliveryStreamName ||
      response.DeliveryStreamARN?.split('/').pop() ||
      '';
    createdStreamName = physicalId;
    reportCreatedResource(logicalId, resourceType, physicalId);
    const arn = response.DeliveryStreamARN;

    this.logger.debug(`Successfully created Firehose delivery stream ${logicalId}: ${physicalId}`);

    // SubscriptionFilter and other dependents fail while the stream is still CREATING.
    await this.waitForActive(
      physicalId,
      logicalId,
      resourceType,
      maskerOrIdentity(context?.maskSecrets)
    );

    return {
      physicalId,
      attributes: {
        Arn: arn,
      },
    };
  } catch (error) {
    const thrown =
      error instanceof ProvisioningError
        ? error
        : this.wrapCaughtError(
            maskerOrIdentity(context?.maskSecrets),
            error,
            (text) =>
              new ProvisioningError(
                `Failed to create Firehose delivery stream ${logicalId}: ${text}`,
                resourceType,
                logicalId,
                undefined,
                error instanceof Error ? error : undefined
              )
          );
    if (createdStreamName !== undefined) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, createdStreamName);
    }
    throw thrown;
  }
}
