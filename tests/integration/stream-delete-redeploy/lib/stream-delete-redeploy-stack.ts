import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as firehose from 'aws-cdk-lib/aws-kinesisfirehose';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as s3 from 'aws-cdk-lib/aws-s3';

/**
 * Stream and role names are stable per run; the bucket name carries the phase as S3 can hold a
 * deleted name.
 * covers: AWS::KinesisFirehose::DeliveryStream
 * covers: AWS::Kinesis::Stream
 * covers: AWS::Kinesis::StreamConsumer
 */
export class StreamDeleteRedeployStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const runId = process.env.CDKD_SRD_RUN_ID ?? 'manual';
    const phase = process.env.CDKD_SRD_PHASE ?? 'a';
    const tagValue = process.env.CDKD_SRD_TAG ?? 'base';
    const fileExtension = process.env.CDKD_SRD_FILE_EXT ?? '.json';
    const trim = process.env.CDKD_SRD_TRIM === '1';
    const encrypt = process.env.CDKD_SRD_ENC === '1';
    const throughputHint = Number(process.env.CDKD_SRD_HINT ?? '7');

    const stream = new kinesis.Stream(this, 'Stream', {
      streamName: `cdkd-stream-redeploy-${runId}`,
      streamMode: kinesis.StreamMode.PROVISIONED,
      shardCount: 1,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    if (process.env.CDKD_SRD_NO_CONSUMER !== '1') {
      new kinesis.CfnStreamConsumer(this, 'Consumer', {
        consumerName: `cdkd-stream-redeploy-${runId}`,
        streamArn: stream.streamArn,
      });
    }

    const bucket = new s3.Bucket(this, 'DeliveryBucket', {
      bucketName: `cdkd-stream-redeploy-${this.account}-${runId}-${phase}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const role = new iam.Role(this, 'DeliveryRole', {
      roleName: `cdkd-stream-redeploy-${runId}`,
      assumedBy: new iam.ServicePrincipal('firehose.amazonaws.com'),
    });
    bucket.grantReadWrite(role);

    const deliveryStream = new firehose.CfnDeliveryStream(this, 'DeliveryStream', {
      deliveryStreamName: `cdkd-stream-redeploy-${runId}`,
      directPutSourceConfiguration: { throughputHintInMBs: throughputHint },
      extendedS3DestinationConfiguration: {
        bucketArn: bucket.bucketArn,
        roleArn: role.roleArn,
        fileExtension,
        ...(trim
          ? {}
          : { prefix: 'data/', errorOutputPrefix: 'errors/', customTimeZone: 'Asia/Tokyo' }),
      },
      tags: [{ key: 'cdkd-srd', value: tagValue }],
      ...(encrypt && { deliveryStreamEncryptionConfigurationInput: { keyType: 'AWS_OWNED_CMK' } }),
    });
    // The role's grant policy must exist before Firehose validates the role.
    deliveryStream.node.addDependency(role);

    const legacyV2 = process.env.CDKD_SRD_LEGACY_V2 === '1';
    const legacyStream = new firehose.CfnDeliveryStream(this, 'LegacyS3DeliveryStream', {
      deliveryStreamName: `cdkd-stream-redeploy-legacy-${runId}`,
      s3DestinationConfiguration: {
        bucketArn: bucket.bucketArn,
        roleArn: role.roleArn,
        ...(legacyV2
          ? {
              prefix: 'legacy-b/',
              compressionFormat: 'GZIP',
              bufferingHints: { intervalInSeconds: 120, sizeInMBs: 10 },
            }
          : {
              prefix: 'legacy-a/',
              compressionFormat: 'UNCOMPRESSED',
              bufferingHints: { intervalInSeconds: 60, sizeInMBs: 5 },
            }),
      },
    });
    legacyStream.node.addDependency(role);
  }
}
