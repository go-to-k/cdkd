import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ecr_assets from 'aws-cdk-lib/aws-ecr-assets';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export class StageAssetsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const zipFn = new lambda.Function(this, 'ZipFn', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '..', 'lambda-src')),
      timeout: cdk.Duration.seconds(30),
    });

    // Keep platform and Lambda architecture matching; without `platform` cdkd builds for the host
    // arch.
    const image = new ecr_assets.DockerImageAsset(this, 'Img', {
      directory: path.join(__dirname, '..', 'docker'),
      platform: ecr_assets.Platform.LINUX_ARM64,
    });
    const imageFn = new lambda.DockerImageFunction(this, 'ImageFn', {
      code: lambda.DockerImageCode.fromEcr(image.repository, { tagOrDigest: image.imageTag }),
      architecture: lambda.Architecture.ARM_64,
      timeout: cdk.Duration.seconds(30),
    });

    new cdk.CfnOutput(this, 'ZipFnName', { value: zipFn.functionName });
    new cdk.CfnOutput(this, 'ImageFnName', { value: imageFn.functionName });
  }
}

export class StageAssetsStage extends cdk.Stage {
  constructor(scope: Construct, id: string, props?: cdk.StageProps) {
    super(scope, id, props);
    new StageAssetsStack(this, 'Stack');
  }
}
