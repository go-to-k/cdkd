import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cloudformation from 'aws-cdk-lib/aws-cloudformation';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

export class WaitConditionEc2SignalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC }],
    });

    const handle = new cloudformation.CfnWaitConditionHandle(this, 'Handle');

    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      'set -euxo pipefail',
      'dnf install -y aws-cfn-bootstrap',
      `/opt/aws/bin/cfn-signal --success true --id boot --data booted --reason 'booted' '${handle.ref}'`,
      `curl -sSf -X PUT -H 'Content-Type:' --data-binary '{"Status":"SUCCESS","UniqueId":"app","Data":"ready","Reason":"app up"}' '${handle.ref}'`
    );

    // A new construct id re-creates the instance, so its user data runs again against the
    // re-issued handle URL.
    const instanceId = process.env.CDKD_TEST_NEW_INSTANCE === 'true' ? 'Instance2' : 'Instance';
    const instance = new ec2.Instance(this, instanceId, {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.MICRO),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
      userData,
      requireImdsv2: true,
    });

    // Deliberately no addDependency(instance): with `--concurrency 1`, only cdkd's implicit
    // signaller edge orders the instance first.
    const wait = new cloudformation.CfnWaitCondition(this, 'Wait', {
      handle: handle.ref,
      timeout: '900',
      count: 2,
    });

    new cdk.CfnOutput(this, 'WaitData', { value: wait.attrData });
    new cdk.CfnOutput(this, 'InstanceId', { value: instance.instanceId });
  }
}
