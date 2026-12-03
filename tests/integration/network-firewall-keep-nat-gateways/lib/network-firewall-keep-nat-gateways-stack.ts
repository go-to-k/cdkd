import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as networkfirewall from 'aws-cdk-lib/aws-networkfirewall';

/**
 * Integ probe for a proxy-mode Network Firewall's write-only
 * `DeleteAssociatedNatGateways` on the delete (go-to-k/cdkd#7617).
 *
 * covers: AWS::NetworkFirewall::Firewall
 * covers: AWS::NetworkFirewall::FirewallPolicy
 * covers: AWS::EC2::VPC
 * covers: AWS::EC2::InternetGateway
 * covers: AWS::EC2::VPCGatewayAttachment
 * covers: AWS::EC2::RouteTable
 * covers: AWS::EC2::Route
 * covers: AWS::EC2::Subnet
 * covers: AWS::EC2::SubnetRouteTableAssociation
 * covers: AWS::EC2::EIP
 *
 * Each firewall has Network Firewall create its NAT gateway
 * (`NatGatewayCreateMappings`). `Keep` declares `DeleteAssociatedNatGateways:
 * false`, which Cloud Control's delete never hands the handler, so the handler
 * deleted the NAT gateway where CloudFormation keeps it. `Plain` declares
 * nothing: its NAT gateway goes with it on either route. verify.sh removes
 * both firewalls (CDKD_TEST_REMOVAL=true), checks Keep's NAT gateway stayed and
 * Plain's went, deletes the kept one by hand (it would otherwise block the
 * subnet and EIP deletes, as it does under CloudFormation), then destroys.
 *
 * Each firewall is a raw `CfnResource`: the L1's typed props predate proxy
 * mode.
 */
export class NetworkFirewallKeepNatGatewaysStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const removal = process.env.CDKD_TEST_REMOVAL === 'true';
    const azs = [cdk.Fn.select(0, cdk.Fn.getAzs()), cdk.Fn.select(1, cdk.Fn.getAzs())];

    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: '10.79.0.0/16',
      tags: [{ key: 'Name', value: this.stackName }],
    });
    const igw = new ec2.CfnInternetGateway(this, 'Igw');
    const attach = new ec2.CfnVPCGatewayAttachment(this, 'IgwAttach', {
      vpcId: vpc.ref,
      internetGatewayId: igw.ref,
    });
    const publicRt = new ec2.CfnRouteTable(this, 'PublicRt', { vpcId: vpc.ref });
    const route = new ec2.CfnRoute(this, 'PublicDefault', {
      routeTableId: publicRt.ref,
      destinationCidrBlock: '0.0.0.0/0',
      gatewayId: igw.ref,
    });
    route.addDependency(attach);

    const policy = new networkfirewall.CfnFirewallPolicy(this, 'Policy', {
      firewallPolicyName: `${this.stackName}-policy`,
      firewallPolicy: {
        statelessDefaultActions: ['aws:forward_to_sfe'],
        statelessFragmentDefaultActions: ['aws:forward_to_sfe'],
      },
    });

    const arms: Array<{ id: string; index: number; keep: boolean }> = [
      { id: 'Keep', index: 0, keep: true },
      { id: 'Plain', index: 1, keep: false },
    ];
    for (const arm of arms) {
      const natSubnet = new ec2.CfnSubnet(this, `${arm.id}NatSubnet`, {
        vpcId: vpc.ref,
        cidrBlock: `10.79.${arm.index}.0/24`,
        availabilityZone: azs[arm.index],
      });
      const association = new ec2.CfnSubnetRouteTableAssociation(this, `${arm.id}NatSubnetRt`, {
        subnetId: natSubnet.ref,
        routeTableId: publicRt.ref,
      });
      const endpointSubnet = new ec2.CfnSubnet(this, `${arm.id}EndpointSubnet`, {
        vpcId: vpc.ref,
        cidrBlock: `10.79.${10 + arm.index}.0/24`,
        availabilityZone: azs[arm.index],
      });
      const eip = new ec2.CfnEIP(this, `${arm.id}Eip`, {
        domain: 'vpc',
        tags: [{ key: 'Name', value: this.stackName }],
      });
      if (removal) continue;
      const firewall = new cdk.CfnResource(this, arm.id, {
        type: 'AWS::NetworkFirewall::Firewall',
        properties: {
          FirewallName: `${this.stackName}-${arm.id.toLowerCase()}`,
          FirewallPolicyArn: policy.ref,
          VpcEndpoint: { VpcId: vpc.ref, SubnetMappings: [{ SubnetId: endpointSubnet.ref }] },
          NatGatewayCreateMappings: [
            {
              SubnetId: natSubnet.ref,
              AllocationIds: [eip.attrAllocationId],
              PrivateIps: [`10.79.${arm.index}.10`],
            },
          ],
          ...(arm.keep && { DeleteAssociatedNatGateways: false }),
        },
      });
      firewall.addResourceDependency(route);
      firewall.addResourceDependency(association);
    }

    new cdk.CfnOutput(this, 'VpcId', { value: vpc.ref });
  }
}
