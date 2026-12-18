import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as firehose from 'aws-cdk-lib/aws-kinesisfirehose';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

/**
 * A Firehose delivery stream reading a named Kinesis stream. Under
 * CDKD_TEST_UPDATE=true the stream is renamed, which replaces it; the delivery
 * stream's `KinesisStreamSourceConfiguration` (create-only, write-only in the
 * schema) holds the stream as a MEMBER, so the delivery stream must be
 * replaced onto the new stream too (go-to-k/cdkd#8603).
 */
export class FirehoseKinesisSourceReplaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env['CDKD_TEST_UPDATE'] === 'true';

    const bucket = new s3.Bucket(this, 'Dest', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    const stream = new kinesis.Stream(this, 'Stream', {
      streamName: update ? 'cdkd-integ-fh-source-b' : 'cdkd-integ-fh-source-a',
      shardCount: 1,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const role = new iam.Role(this, 'FhRole', {
      assumedBy: new iam.ServicePrincipal('firehose.amazonaws.com'),
    });
    stream.grantRead(role);
    bucket.grantReadWrite(role);

    const deliveryStream = new firehose.CfnDeliveryStream(this, 'Fh', {
      deliveryStreamType: 'KinesisStreamAsSource',
      kinesisStreamSourceConfiguration: {
        kinesisStreamArn: stream.streamArn,
        roleArn: role.roleArn,
      },
      extendedS3DestinationConfiguration: {
        bucketArn: bucket.bucketArn,
        roleArn: role.roleArn,
        prefix: update ? 'v2/' : 'v1/',
        bufferingHints: { intervalInSeconds: 60, sizeInMBs: 1 },
      },
    });
    deliveryStream.node.addDependency(role);
  }
}
