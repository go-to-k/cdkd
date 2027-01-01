import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as firehose from 'aws-cdk-lib/aws-kinesisfirehose';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';

/**
 * verify.sh starts the encryption switches itself, so the template never declares encryption.
 * covers: AWS::KinesisFirehose::DeliveryStream
 */
export class FirehoseEncryptionSwitchStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, 'Bucket', { removalPolicy: cdk.RemovalPolicy.DESTROY });
    const role = new iam.Role(this, 'Role', {
      assumedBy: new iam.ServicePrincipal('firehose.amazonaws.com'),
    });
    bucket.grantReadWrite(role);

    const stream = new firehose.CfnDeliveryStream(this, 'Stream', {
      extendedS3DestinationConfiguration: {
        bucketArn: bucket.bucketArn,
        roleArn: role.roleArn,
        bufferingHints: {
          intervalInSeconds: process.env.CDKD_TEST_UPDATE === 'true' ? 120 : 60,
          sizeInMBs: 5,
        },
      },
    });
    stream.overrideLogicalId('Stream');
    stream.node.addDependency(role);
  }
}
