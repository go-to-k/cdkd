import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** x86_64 matches the linux/amd64 bootstrap build. go1.x uses L1 so that cdkd, not CDK, rejects it. */
export class LocalInvokeProvidedStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new lambda.Function(this, 'BootstrapHandler', {
      runtime: lambda.Runtime.PROVIDED_AL2023,
      architecture: lambda.Architecture.X86_64,
      handler: 'bootstrap',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda/build')),
      environment: {
        GREETING: 'hello',
      },
      timeout: cdk.Duration.seconds(30),
      memorySize: 256,
    });

    const inlineRole = new iam.Role(this, 'InlineHandlerRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    new lambda.CfnFunction(this, 'ProvidedAl2023InlineHandler', {
      runtime: 'provided.al2023',
      handler: 'bootstrap',
      role: inlineRole.roleArn,
      code: {
        zipFile: '// provided.* does not actually accept inline source.',
      },
      timeout: 30,
      memorySize: 128,
    });

    new lambda.CfnFunction(this, 'ProvidedAl2InlineHandler', {
      runtime: 'provided.al2',
      handler: 'bootstrap',
      role: inlineRole.roleArn,
      code: {
        zipFile: '// provided.* does not actually accept inline source.',
      },
      timeout: 30,
      memorySize: 128,
    });

    new lambda.CfnFunction(this, 'Go1xHandler', {
      runtime: 'go1.x',
      handler: 'main',
      role: inlineRole.roleArn,
      code: {
        zipFile: '// go1.x was deprecated on 2024-01-08; no longer invocable.',
      },
      timeout: 30,
      memorySize: 128,
    });
  }
}
