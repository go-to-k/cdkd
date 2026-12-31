import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * The auto-delete custom resource answers the bucket's name as its physical id, so the new bucket,
 * its policy and the custom resource share one id (#9886). The parameters are readers that the
 * rollback updates in place; `LastReader` is updated last and can fail that update.
 *
 * covers: AWS::S3::Bucket
 * covers: AWS::S3::BucketPolicy
 */
export class RollbackAutodeleteBucketRenameStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const suffix = process.env.BUCKET_SUFFIX ?? 'one';

    const bucket = new s3.Bucket(this, 'Bucket', {
      bucketName: `cdkd-autodel-rename-${this.account}-${this.region}-${suffix}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    const reader = new ssm.StringParameter(this, 'Reader', {
      parameterName: `/${this.stackName}/bucket`,
      stringValue: bucket.bucketName,
    });

    // A Standard parameter takes 4 KB: AWS refuses this update of a resource that reads the bucket.
    const lastReader = new ssm.CfnParameter(this, 'LastReader', {
      name: `/${this.stackName}/last-reader`,
      type: 'String',
      tier: 'Standard',
      value: cdk.Fn.join('', [
        bucket.bucketName,
        process.env.INJECT_FAIL === 'update' ? 'x'.repeat(4097) : '',
      ]),
    });
    lastReader.node.addDependency(bucket, reader);

    if (process.env.INJECT_FAIL === 'create') {
      // CreateQueue refuses a dead-letter queue that does not exist.
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        redrivePolicy: {
          deadLetterTargetArn: `arn:${this.partition}:sqs:${this.region}:${this.account}:${this.stackName}-missing-dlq`,
          maxReceiveCount: 3,
        },
      });
      failing.node.addDependency(bucket, reader);
    }
  }
}
