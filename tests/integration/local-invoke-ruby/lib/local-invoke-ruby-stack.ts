import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Set the host arch on every Lambda: the default X86_64 is emulated on arm64 hosts, where the RIE
 * faults.
 */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

/**
 * InlineHandler uses CfnFunction because `lambda.Code.fromInline` refuses Ruby at synth, though
 * Lambda accepts it.
 */
export class LocalInvokeRubyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new lambda.Function(this, 'EchoHandler', {
      runtime: lambda.Runtime.RUBY_3_3,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      architecture: HOST_ARCHITECTURE,
      environment: {
        GREETING: 'hello',
      },
      timeout: cdk.Duration.seconds(10),
    });

    const inlineRole = new iam.Role(this, 'InlineHandlerRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    new lambda.CfnFunction(this, 'InlineHandler', {
      runtime: 'ruby3.3',
      handler: 'index.handler',
      role: inlineRole.roleArn,
      architectures: [HOST_ARCHITECTURE.name],
      code: {
        zipFile: [
          'def handler(event:, context:)',
          '  { "inlineEcho" => event }',
          'end',
          '',
        ].join('\n'),
      },
      timeout: 10,
    });
  }
}
