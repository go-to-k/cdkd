import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';

export class ParametersStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const bucketPrefix = new cdk.CfnParameter(this, 'BucketPrefix', {
      type: 'String',
      default: 'cdkd-test',
      description: 'Prefix for the S3 bucket name',
      minLength: 3,
      maxLength: 20,
    });

    const enableVersioning = new cdk.CfnParameter(this, 'EnableVersioning', {
      type: 'String',
      default: 'false',
      allowedValues: ['true', 'false'],
      description: 'Enable S3 bucket versioning',
    });

    const bucket = new cdk.aws_s3.CfnBucket(this, 'ParameterizedBucket', {
      bucketName: `${bucketPrefix.valueAsString}-bucket`,
      versioningConfiguration: {
        status: enableVersioning.valueAsString === 'true' ? 'Enabled' : 'Suspended',
      },
      tags: [
        {
          key: 'Prefix',
          value: bucketPrefix.valueAsString,
        },
      ],
    });

    new cdk.CfnOutput(this, 'BucketName', {
      value: bucket.ref,
      description: 'Created bucket name',
    });

    new cdk.CfnOutput(this, 'UsedPrefix', {
      value: bucketPrefix.valueAsString,
      description: 'Bucket prefix used',
    });
  }
}
