import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export class LocalInvokeBuildkitStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new lambda.DockerImageFunction(this, 'BuildkitHandler', {
      code: lambda.DockerImageCode.fromImageAsset(path.join(__dirname, '../docker'), {
        target: 'final',
        buildArgs: {
          GREETING_BUILD_ARG: 'compiled-in-from-cdk',
        },
        buildSecrets: {
          mysecret: cdk.DockerBuildSecret.fromSrc('secret.txt'),
        },
      }),
      environment: {
        GREETING: 'hello-buildkit',
      },
      timeout: cdk.Duration.seconds(10),
    });
  }
}
