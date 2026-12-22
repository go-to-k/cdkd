import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * covers: AWS::EC2::Route
 * covers: AWS::EC2::NetworkAcl
 * covers: AWS::EC2::NetworkAclEntry
 * covers: AWS::EC2::PrefixList
 * covers: AWS::EC2::TransitGateway
 * covers: AWS::EC2::TransitGatewayAttachment
 * covers: AWS::EC2::VPNGateway
 * covers: AWS::EC2::VPCGatewayAttachment
 */
export class Ec2RouteTargetsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: '10.50.0.0/16',
      tags: [{ key: 'Name', value: 'cdkd-route-targets-vpc' }],
    });

    const acl = new ec2.CfnNetworkAcl(this, 'Acl', { vpcId: vpc.ref });
    new ec2.CfnNetworkAclEntry(this, 'Entry', {
      networkAclId: acl.ref, ruleNumber: 123, protocol: -1, ruleAction: 'deny',
      egress: false, cidrBlock: '192.0.2.0/24',
    });

    const subnet = new ec2.CfnSubnet(this, 'Subnet', {
      vpcId: vpc.ref,
      availabilityZone: process.env.CDKD_ROUTE_TARGETS_AZ,
      cidrBlock: '10.50.1.0/24',
      tags: [{ key: 'Name', value: 'cdkd-route-targets-subnet' }],
    });

    const igw = new ec2.CfnInternetGateway(this, 'Igw', {
      tags: [{ key: 'Name', value: 'cdkd-route-targets-igw' }],
    });

    const igwAttachment = new ec2.CfnVPCGatewayAttachment(this, 'IgwAttachment', {
      vpcId: vpc.ref,
      internetGatewayId: igw.ref,
    });

    const routeTable = new ec2.CfnRouteTable(this, 'RouteTable', {
      vpcId: vpc.ref,
      tags: [{ key: 'Name', value: 'cdkd-route-targets-rtb' }],
    });

    const prefixList = new ec2.CfnPrefixList(this, 'PrefixList', {
      prefixListName: 'cdkd-route-targets-pl',
      addressFamily: 'IPv4',
      maxEntries: 4,
      entries: [
        { cidr: '10.100.0.0/16', description: 'integ test destination' },
        ...(isUpdate ? [{ cidr: '10.101.0.0/16', description: 'integ test 7007' }] : []),
      ],
      tags: [{ key: 'Name', value: 'cdkd-route-targets-pl' }],
    });
    // Joined into a string: SSM takes no number, and cdkd sends a resolved scalar as is.
    new ssm.CfnParameter(this, 'PrefixListVersionReader', {
      name: 'cdkd-route-targets-pl-version',
      type: 'String',
      value: cdk.Fn.join('', ['v', cdk.Token.asString(prefixList.getAtt('Version'))]),
    });

    const tgw = new ec2.CfnTransitGateway(this, 'Tgw', {
      // Tags alone leave CloudFormation's modify request empty; the added CIDR gives it a real
      // option.
      transitGatewayCidrBlocks: isUpdate && process.env.CDKD_TGW_TAGS_ONLY !== 'true'
        ? ['10.30.0.0/24'] : undefined,
      defaultRouteTableAssociation: isUpdate ? undefined : 'disable',
      tags: [{ key: 'Name', value: 'cdkd-route-targets-tgw' }],
    });

    const tgwAttachment = new ec2.CfnTransitGatewayAttachment(this, 'TgwAttachment', {
      transitGatewayId: tgw.ref,
      vpcId: vpc.ref,
      subnetIds: [subnet.ref],
      tags: [{ key: 'Name', value: 'cdkd-route-targets-tgw-attachment' }],
    });

    const plRoute = new ec2.CfnRoute(this, 'PrefixListRoute', {
      routeTableId: routeTable.ref,
      destinationPrefixListId: prefixList.attrPrefixListId,
      ...(isUpdate ? { transitGatewayId: tgw.ref } : { gatewayId: igw.ref }),
    });
    // Depend on both attachments so either phase's route target is ready at CreateRoute.
    plRoute.addDependency(igwAttachment);
    plRoute.addDependency(tgwAttachment);

    const tgwRoute = new ec2.CfnRoute(this, 'TgwRoute', {
      routeTableId: routeTable.ref,
      destinationCidrBlock: '10.200.0.0/16',
      transitGatewayId: tgw.ref,
    });
    tgwRoute.addDependency(tgwAttachment);

    // For InstanceRoute, DescribeRouteTables returns both the instance and its primary ENI; only
    // the declared target can go back to ReplaceRoute.
    const instance = new ec2.CfnInstance(this, 'Instance', {
      imageId: ec2.MachineImage.latestAmazonLinux2023().getImage(this).imageId,
      instanceType: 't3.nano',
      subnetId: subnet.ref,
      tags: [{ key: 'Name', value: 'cdkd-route-targets-instance' }],
    });
    new ec2.CfnRoute(this, 'InstanceRoute', {
      routeTableId: routeTable.ref,
      destinationCidrBlock: '10.230.0.0/16',
      instanceId: instance.ref,
    });

    const vgw = new ec2.CfnVPNGateway(this, 'Vgw', {
      type: 'ipsec.1',
      tags: [{ key: 'Name', value: 'cdkd-route-targets-vgw' }],
    });
    const vgw2 = isUpdate
      ? new ec2.CfnVPNGateway(this, 'Vgw2', {
          type: 'ipsec.1',
          tags: [{ key: 'Name', value: 'cdkd-route-targets-vgw2' }],
        })
      : undefined;
    const vgwAttachment = new ec2.CfnVPCGatewayAttachment(this, 'VgwAttachment', {
      vpcId: vpc.ref,
      vpnGatewayId: (vgw2 ?? vgw).ref,
    });
    const vgwRoute = new ec2.CfnRoute(this, 'VgwRoute', {
      routeTableId: routeTable.ref,
      destinationCidrBlock: '10.210.0.0/16',
      gatewayId: vgw.ref,
    });
    vgwRoute.addDependency(vgwAttachment);

    // Expected to fail: EC2 rejecting the nonexistent ODB network ARN proves the field reached
    // CreateRoute.
    if (process.env.CDKD_TEST_ODB_PROBE === 'true') {
      new ec2.CfnRoute(this, 'OdbProbeRoute', {
        routeTableId: routeTable.ref,
        destinationCidrBlock: '10.220.0.0/16',
        odbNetworkArn: cdk.Fn.sub(
          'arn:${AWS::Partition}:odb:${AWS::Region}:${AWS::AccountId}:odb-network/odbnet_cdkd5631probe'
        ),
      });
    }

    new cdk.CfnOutput(this, 'RouteTableId', { value: routeTable.ref });
    new cdk.CfnOutput(this, 'PrefixListId', { value: prefixList.attrPrefixListId });
    new cdk.CfnOutput(this, 'TransitGatewayId', { value: tgw.ref });
    new cdk.CfnOutput(this, 'IgwAttachmentType', { value: igwAttachment.attrAttachmentType });
    new cdk.CfnOutput(this, 'VgwAttachmentType', { value: vgwAttachment.attrAttachmentType });
  }
}
