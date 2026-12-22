import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ecr_assets from 'aws-cdk-lib/aws-ecr-assets';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export class DockerImageAssetStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Keep both pinned to ARM_64: unpinned, the image builds for the host arch but Lambda defaults
    // to x86_64.
    const fn = new lambda.DockerImageFunction(this, 'DockerHandler', {
      code: lambda.DockerImageCode.fromImageAsset(path.join(__dirname, '../docker'), {
        platform: ecr_assets.Platform.LINUX_ARM64,
      }),
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      environment: {
        DEPLOYED_BY: 'cdkd',
      },
      ...(process.env['CDKD_TEST_IMAGE_RMC'] === '1' && {
        runtimeManagementMode: lambda.RuntimeManagementMode.FUNCTION_UPDATE,
      }),
    });

    new cdk.CfnOutput(this, 'FunctionName', {
      value: fn.functionName,
      description: 'Docker image Lambda function name',
    });
  }
}
