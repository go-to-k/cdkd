import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

export class S3AutoDeleteObjectsDisableStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const disabled = process.env.CDKD_TEST_UPDATE === 'true';

    const bucket = new s3.Bucket(this, 'Bucket', {
      bucketName: `cdkd-autodel-disable-${this.account}-${this.region}`,
      removalPolicy: disabled ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: !disabled,
    });

    new cdk.CfnOutput(this, 'BucketName', { value: bucket.bucketName });
  }
}
