import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3_assets from 'aws-cdk-lib/aws-s3-assets';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import type { Construct } from 'constructs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// covers: AWS::IAM::Policy
// covers: AWS::S3::BucketPolicy
export class AssetMigrationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const dataAsset = new s3_assets.Asset(this, 'DataAsset', {
      path: 'lambda/data.json',
    });

    new lambda.Function(this, 'Handler', {
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: 'index.handler',
      code: lambda.Code.fromAsset('lambda'),
      environment: {
        DATA_ASSET_URL: dataAsset.s3ObjectUrl,
      },
    });

    const child = new cdk.NestedStack(this, 'Child');
    new lambda.Function(child, 'ChildHandler', {
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: 'index.handler',
      code: lambda.Code.fromAsset('child-lambda'),
    });
  }
}

export class AssetMigrationImageStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new lambda.DockerImageFunction(this, 'ImageHandler', {
      code: lambda.DockerImageCode.fromImageAsset('image'),
    });
  }
}

/**
 * No autoDeleteObjects: it adds a second IAM::Policy that breaks verify.sh's lookup, so verify.sh
 * empties the bucket itself.
 */
export class AssetMigrationImportStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, 'SiteBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new s3deploy.BucketDeployment(this, 'DeployAssets', {
      sources: [s3deploy.Source.asset(path.join(__dirname, '../site'))],
      destinationBucket: bucket,
    });

    new cdk.CfnOutput(this, 'SiteBucketName', { value: bucket.bucketName });
  }
}
