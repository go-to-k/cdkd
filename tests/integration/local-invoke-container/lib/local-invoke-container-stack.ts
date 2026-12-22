import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export class LocalInvokeContainerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new lambda.DockerImageFunction(this, 'EchoHandler', {
      code: lambda.DockerImageCode.fromImageAsset(path.join(__dirname, '../docker'), {
        // Obviously fake sentinel; verify.sh asserts a --verbose build log masks it.
        buildArgs: { CDKD_SENTINEL_ARG: 'FAKE-SENTINEL-NOT-A-SECRET-7f1e' },
      }),
      environment: {
        GREETING: 'hello',
      },
      timeout: cdk.Duration.seconds(10),
    });

    // Built for the HOST architecture so neither the function nor the mounted RIE runs under
    // emulation.
    new lambda.DockerImageFunction(this, 'NonAwsBaseHandler', {
      code: lambda.DockerImageCode.fromImageAsset(path.join(__dirname, '../docker-non-aws')),
      architecture: process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64,
      environment: {
        GREETING: 'from-non-aws-base',
      },
      timeout: cdk.Duration.seconds(10),
    });
  }
}
