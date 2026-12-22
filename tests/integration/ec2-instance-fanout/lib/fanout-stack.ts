import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * Raw L1 instances stay on the SDK path, which has the IAM-propagation retry (Cloud Control would
 * hide it).
 */
export class Ec2InstanceFanoutStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const suffix = this.node.tryGetContext('suffix');
    if (!suffix) {
      throw new Error('pass -c suffix=<unique> so the IAM names are cold (see fixture doc)');
    }

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ cidrMask: 24, name: 'Public', subnetType: ec2.SubnetType.PUBLIC }],
    });

    const securityGroup = new ec2.SecurityGroup(this, 'InstanceSG', {
      vpc,
      description: 'Fan-out fixture SG (no ingress)',
      allowAllOutbound: true,
    });

    // The per-run suffix keeps the names cold: a re-created profile under a warm name propagates
    // much faster.
    const role = new iam.Role(this, 'InstanceRole', {
      roleName: `fanout-role-${suffix}`,
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
    });
    const profile = new iam.CfnInstanceProfile(this, 'InstanceProfile', {
      instanceProfileName: `fanout-prof-${suffix}`,
      roles: [role.roleName],
    });

    const ami = ec2.MachineImage.latestAmazonLinux2023().getImage(this).imageId;

    for (let i = 0; i < 10; i++) {
      new ec2.CfnInstance(this, `Instance${i}`, {
        imageId: ami,
        instanceType: 't3.nano',
        subnetId: vpc.publicSubnets[0].subnetId,
        availabilityZone: vpc.publicSubnets[0].availabilityZone,
        securityGroupIds: [securityGroup.securityGroupId],
        // All instances share one profile on purpose, so their RunInstances retries overlap the
        // same propagation window.
        iamInstanceProfile: profile.ref,
      });
    }
  }
}
