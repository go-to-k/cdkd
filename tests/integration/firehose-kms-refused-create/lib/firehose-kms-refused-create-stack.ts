import * as cdk from 'aws-cdk-lib';
import * as firehose from 'aws-cdk-lib/aws-kinesisfirehose';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

/**
 * Firehose refuses a create over an unusable KMS key, and keeps the stream in CREATING_FAILED.
 *
 * covers: AWS::KinesisFirehose::DeliveryStream
 */
export class FirehoseKmsRefusedCreateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const fixed = process.env.CDKD_TEST_UPDATE === 'fixed';
    const key = new kms.Key(this, 'Key', {
      enabled: false,
      pendingWindow: cdk.Duration.days(7),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const bucket = new s3.Bucket(this, 'Bucket', { removalPolicy: cdk.RemovalPolicy.DESTROY });
    const role = new iam.Role(this, 'Role', {
      assumedBy: new iam.ServicePrincipal('firehose.amazonaws.com'),
    });
    bucket.grantReadWrite(role);

    // Unnamed: both deploys send the name cdkd makes from the stack and the logical id.
    const stream = new firehose.CfnDeliveryStream(this, 'Stream', {
      extendedS3DestinationConfiguration: { bucketArn: bucket.bucketArn, roleArn: role.roleArn },
      ...(!fixed && {
        deliveryStreamEncryptionConfigurationInput: {
          keyType: 'CUSTOMER_MANAGED_CMK',
          keyArn: key.keyArn,
        },
      }),
    });
    stream.overrideLogicalId('Stream');
    stream.node.addDependency(role);
  }
}
