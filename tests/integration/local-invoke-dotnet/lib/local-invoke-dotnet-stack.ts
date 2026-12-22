import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';

/** HOST architecture: under emulation on arm64 the base image's Go RIE faults intermittently. */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** InlineHandler uses L1 CfnFunction because Code.fromInline refuses .NET at synth time. */
export class LocalInvokeDotnetStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new lambda.Function(this, 'EchoHandler', {
      runtime: lambda.Runtime.DOTNET_8,
      handler: 'Function::Function.Handler::HandleRequest',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda/publish')),
      architecture: HOST_ARCHITECTURE,
      environment: {
        GREETING: 'hello',
      },
      timeout: cdk.Duration.seconds(30),
      memorySize: 512,
    });

    const inlineRole = new iam.Role(this, 'InlineHandlerRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    new lambda.CfnFunction(this, 'InlineHandler', {
      runtime: 'dotnet8',
      handler: 'Function::Function.Handler::HandleRequest',
      role: inlineRole.roleArn,
      architectures: [HOST_ARCHITECTURE.name],
      code: {
        zipFile: '// .NET does not actually accept inline source.',
      },
      timeout: 30,
      memorySize: 512,
    });
  }
}
