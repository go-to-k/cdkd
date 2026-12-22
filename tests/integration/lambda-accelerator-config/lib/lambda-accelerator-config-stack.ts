import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import type { Construct } from 'constructs';

/**
 *   covers: AWS::Lambda::Function
 *   covers: AWS::Lambda::CapacityProvider
 */
export class LambdaAcceleratorConfigStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const updating = process.env['CDKD_TEST_UPDATE'] === 'true';
    const removal = process.env['CDKD_TEST_REMOVAL'] === 'true';

    // Keep one subnet and 4-vCPU GPU types, so one instance fits an 8-vCPU G quota.
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
    });
    const sg = new ec2.SecurityGroup(this, 'LmiSg', { vpc });

    // Named so verify.sh's cleanup can delete it without reading state.
    const provider = new lambda.CapacityProvider(this, 'GpuProvider', {
      capacityProviderName: `${this.stackName}-gpu`,
      subnets: vpc.isolatedSubnets,
      securityGroups: [sg],
      architectures: [lambda.Architecture.X86_64],
      instanceTypeFilter: lambda.InstanceTypeFilter.allow([
        new ec2.InstanceType('g4dn.xlarge'),
        new ec2.InstanceType('g5.xlarge'),
        new ec2.InstanceType('g6.xlarge'),
      ]),
    });

    const fn = new lambda.DockerImageFunction(this, 'GpuFn', {
      code: lambda.DockerImageCode.fromImageAsset('gpu-image', {
        platform: Platform.LINUX_AMD64,
      }),
      architecture: lambda.Architecture.X86_64,
      memorySize: 4096,
      timeout: cdk.Duration.seconds(30),
    });
    provider.addFunction(fn, {
      publishToLatestPublished: true,
      latestPublishedScalingConfig: { minExecutionEnvironments: 1, maxExecutionEnvironments: 1 },
    });
    if (!removal) {
      (fn.node.defaultChild as lambda.CfnFunction).addPropertyOverride('AcceleratorConfig', {
        AcceleratorMemorySize: updating ? 6 : 12,
      });
    }

    new cdk.CfnOutput(this, 'ProviderArn', { value: provider.capacityProviderArn });
  }
}
