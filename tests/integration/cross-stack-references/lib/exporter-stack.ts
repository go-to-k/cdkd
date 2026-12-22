import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';

export class ExporterStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, 'SharedBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: false,
    });

    new cdk.CfnOutput(this, 'BucketNameExport', {
      value: bucket.bucketName,
      description: 'Name of the shared S3 bucket',
      exportName: 'SharedBucketName',
    });

    new cdk.CfnOutput(this, 'BucketArnExport', {
      value: bucket.bucketArn,
      description: 'ARN of the shared S3 bucket',
      exportName: 'SharedBucketArn',
    });
  }
}
