import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

export class SgCircularDependencyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // verify.sh finds resources by this tag, not aws:cdk:path, which AWS reserves and cdkd cannot
    // set.
    cdk.Tags.of(this).add('cdkd:integ-fixture', 'sg-circular-dependency');

    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.60.0.0/16'),
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [
        {
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 24,
        },
      ],
    });

    const sgA = new ec2.SecurityGroup(this, 'SgA', {
      vpc,
      description: 'SG-A - allows ingress from SG-B (circular ref test)',
      allowAllOutbound: false,
    });

    const sgB = new ec2.SecurityGroup(this, 'SgB', {
      vpc,
      description: 'SG-B - allows ingress from SG-A (circular ref test)',
      allowAllOutbound: false,
    });

    sgA.addIngressRule(sgB, ec2.Port.tcp(443), 'Allow HTTPS from SG-B');
    sgB.addIngressRule(sgA, ec2.Port.tcp(443), 'Allow HTTPS from SG-A');

    new cdk.CfnOutput(this, 'VpcId', {
      value: vpc.vpcId,
      description: 'VPC ID (both SGs live in this VPC)',
    });

    new cdk.CfnOutput(this, 'SgAId', {
      value: sgA.securityGroupId,
      description: 'SG-A id (allows ingress from SG-B)',
    });

    new cdk.CfnOutput(this, 'SgBId', {
      value: sgB.securityGroupId,
      description: 'SG-B id (allows ingress from SG-A)',
    });
  }
}
