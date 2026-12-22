import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';

/**
 * covers: AWS::Lambda::CapacityProvider
 * covers: AWS::Lambda::Function
 */
export class LambdaCapacityProviderDefaultNameStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 3,
      natGateways: 0,
      subnetConfiguration: [{ name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
    });
    const sg = new ec2.SecurityGroup(this, 'LmiSg', { vpc });

    // Deliberately no `capacityProviderName`: the case under test.
    const provider = new lambda.CapacityProvider(this, 'Provider', {
      subnets: vpc.isolatedSubnets,
      securityGroups: [sg],
      architectures: [lambda.Architecture.ARM_64],
    });
    // Keep unnamed with no function: verify.sh repoints its state at a differently named provider.
    const spare = new lambda.CapacityProvider(this, 'SpareProvider', {
      subnets: vpc.isolatedSubnets,
      securityGroups: [sg],
      architectures: [lambda.Architecture.ARM_64],
    });
    if (process.env.CDKD_TEST_UPDATE === 'true') {
      cdk.Tags.of(provider).add('cdkd-integ-phase', 'update');
      cdk.Tags.of(spare).add('cdkd-integ-phase', 'update');
    }

    const updating = process.env.CDKD_TEST_UPDATE === 'true';
    const fn = new lambda.Function(this, 'Handler', {
      description: updating ? 'cdkd-integ-updated' : 'cdkd-integ-initial',
      runtime: lambda.Runtime.PYTHON_3_13,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 2048,
      timeout: cdk.Duration.minutes(updating ? 2 : 1),
      handler: 'index.handler',
      code: lambda.Code.fromInline('def handler(event, context):\n    return {}\n'),
    });
    provider.addFunction(fn, {
      publishToLatestPublished: true,
      latestPublishedScalingConfig: {
        minExecutionEnvironments: 1,
        maxExecutionEnvironments: updating ? 3 : 2,
      },
    });

    new cdk.CfnOutput(this, 'ProviderArn', { value: provider.capacityProviderArn });
  }
}
