import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as pcs from 'aws-cdk-lib/aws-pcs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/** CDKD_TEST_CLUSTERS=true adds the two clusters to the network. */
export class PcsClusterSerialCreateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [{ name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
    });
    const subnetId = vpc.isolatedSubnets[0]!.subnetId;
    new cdk.CfnOutput(this, 'SubnetId', { value: subnetId });
    new cdk.CfnOutput(this, 'SecurityGroupId', { value: vpc.vpcDefaultSecurityGroup });

    if (process.env['CDKD_TEST_CLUSTERS'] !== 'true') return;

    const cluster = (name: string) =>
      new pcs.CfnCluster(this, name, {
        name: `${process.env['CDKD_TEST_PREFIX'] ?? 'cdkd-integ-serial'}-${name.toLowerCase()}`,
        size: 'SMALL',
        scheduler: { type: 'SLURM', version: '25.05' },
        networking: { subnetIds: [subnetId], securityGroupIds: [vpc.vpcDefaultSecurityGroup] },
      });
    cluster('First');
    const second = cluster('Second');
    // AWS can accept two creates sent in the same second. The parameters send Second later.
    let previous: cdk.CfnResource | undefined;
    for (let i = 0; i < 5; i++) {
      const delay = new ssm.CfnParameter(this, `Delay${i}`, { type: 'String', value: 'x' });
      if (previous !== undefined) delay.addDependency(previous);
      previous = delay;
    }
    second.addDependency(previous!);
  }
}
