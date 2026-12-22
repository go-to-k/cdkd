import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ecr_assets from 'aws-cdk-lib/aws-ecr-assets';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export class MultiAssetStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Pin platform AND architecture to ARM_64: otherwise cdkd builds for the host arch and can
    // push an arm64 image to an x86_64 Lambda.
    const dockerFn = new lambda.DockerImageFunction(this, 'DockerHandler', {
      code: lambda.DockerImageCode.fromImageAsset(path.join(__dirname, '../docker'), {
        platform: ecr_assets.Platform.LINUX_ARM64,
      }),
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      environment: {
        DEPLOYED_BY: 'cdkd',
      },
    });

    const configAsset = new s3assets.Asset(this, 'ConfigAsset', {
      path: path.join(__dirname, '../asset-data'),
    });

    const alphaFn = new lambda.Function(this, 'AlphaHandler', {
      runtime: lambda.Runtime.PYTHON_3_12,
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda-alpha')),
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      environment: {
        CONFIG_BUCKET: configAsset.s3BucketName,
        CONFIG_KEY: configAsset.s3ObjectKey,
      },
    });
    configAsset.grantRead(alphaFn);

    const betaFn = new lambda.Function(this, 'BetaHandler', {
      runtime: lambda.Runtime.PYTHON_3_12,
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda-beta')),
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
    });

    const gammaFn = new lambda.Function(this, 'GammaHandler', {
      runtime: lambda.Runtime.PYTHON_3_12,
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda-gamma')),
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
    });

    new cdk.CfnOutput(this, 'DockerFunctionName', { value: dockerFn.functionName });
    new cdk.CfnOutput(this, 'AlphaFunctionName', { value: alphaFn.functionName });
    new cdk.CfnOutput(this, 'BetaFunctionName', { value: betaFn.functionName });
    new cdk.CfnOutput(this, 'GammaFunctionName', { value: gammaFn.functionName });
    new cdk.CfnOutput(this, 'ConfigBucket', { value: configAsset.s3BucketName });
    new cdk.CfnOutput(this, 'ConfigKey', { value: configAsset.s3ObjectKey });
  }
}
