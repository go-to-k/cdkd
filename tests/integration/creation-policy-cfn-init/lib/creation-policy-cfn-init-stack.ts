import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

export class CreationPolicyCfnInitStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC }],
    });

    const instanceProps = {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.MICRO),
      machineImage:
        process.env.CDKD_TEST_UPDATE === 'true'
          ? ec2.MachineImage.latestAmazonLinux2()
          : ec2.MachineImage.latestAmazonLinux2023(),
      requireImdsv2: true,
      initOptions: { timeout: cdk.Duration.minutes(10), includeRole: true },
    };

    new ec2.Instance(this, 'Instance', {
      ...instanceProps,
      init: ec2.CloudFormationInit.fromElements(
        ec2.InitFile.fromString('/tmp/cdkd-6705.txt', 'from-receiver-metadata'),
        ec2.InitCommand.shellCommand('grep -q from-receiver-metadata /tmp/cdkd-6705.txt')
      ),
    });

    new ec2.Instance(this, 'UnsignedInstance', {
      ...instanceProps,
      initOptions: { timeout: cdk.Duration.minutes(10) },
      init: ec2.CloudFormationInit.fromElements(ec2.InitCommand.shellCommand('true')),
    });

    if (process.env.CDKD_TEST_FAIL === 'true') {
      new ec2.Instance(this, 'FailingInstance', {
        ...instanceProps,
        init: ec2.CloudFormationInit.fromElements(ec2.InitCommand.shellCommand('exit 1')),
      });
    }
  }
}
