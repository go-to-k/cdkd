import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

/**
 * Consecutive phases must differ or nothing flips; the first diff uses `pinned`, the last `flip`
 * (no change).
 */
const SECURITY_GROUP_BY_PHASE: Record<string, 'A' | 'B'> = {
  base: 'A',
  seed: 'B',
  pinned: 'A',
  flip: 'B',
};

/** covers: AWS::EC2::VPCEndpoint */
export class CcToSdkRerouteVpcEndpointStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_PHASE ?? 'base';
    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.83.0.0/16'),
      maxAzs: 1,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [
        { cidrMask: 24, name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });
    const groupA = new ec2.SecurityGroup(this, 'GroupA', { vpc, description: 'reroute group A' });
    const groupB = new ec2.SecurityGroup(this, 'GroupB', { vpc, description: 'reroute group B' });

    const declared = (SECURITY_GROUP_BY_PHASE[phase] ?? 'A') === 'A' ? groupA : groupB;
    const endpoint = new ec2.CfnVPCEndpoint(this, 'RerouteEndpoint', {
      vpcId: vpc.vpcId,
      vpcEndpointType: 'Interface',
      serviceName: `com.amazonaws.${this.region}.sts`,
      subnetIds: [vpc.isolatedSubnets[0]!.subnetId],
      securityGroupIds: [declared.securityGroupId],
      privateDnsEnabled: false,
    });

    new cdk.CfnOutput(this, 'GroupAId', { value: groupA.securityGroupId });
    new cdk.CfnOutput(this, 'GroupBId', { value: groupB.securityGroupId });
    new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
    new cdk.CfnOutput(this, 'EndpointRef', { value: endpoint.ref });
    new cdk.CfnOutput(this, 'EndpointEnis', {
      value: cdk.Fn.join(',', endpoint.attrNetworkInterfaceIds),
    });
  }
}
