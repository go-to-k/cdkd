import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * AWS::EC2::Route extra-target-type fixture (issue #609 backfill).
 *
 * covers: AWS::EC2::Route
 * covers: AWS::EC2::NetworkAcl
 * covers: AWS::EC2::NetworkAclEntry
 * covers: AWS::EC2::PrefixList
 * covers: AWS::EC2::TransitGateway
 * covers: AWS::EC2::TransitGatewayAttachment
 * covers: AWS::EC2::VPNGateway
 * covers: AWS::EC2::VPCGatewayAttachment
 *
 * Exercises the two formerly SDK-unwired Route properties that are
 * live-testable without Wavelength / Outposts / Cloud WAN:
 *
 * - `DestinationPrefixListId` — a route whose DESTINATION is a
 *   customer-managed prefix list (also exercises the `rtb|pl-...`
 *   physicalId form on create, update, and delete).
 * - `TransitGatewayId` — a route whose TARGET is a Transit Gateway
 *   (via a VPC attachment the route depends on).
 *
 * - `VPCGatewayAttachment.VpnGatewayId` (issue #2762) — a VPN gateway
 *   attachment the SDK provider now makes itself (it used to route through
 *   Cloud Control), plus a route through that gateway, which AWS accepts only
 *   once the attachment is `attached`.
 *
 * - `OdbNetworkArn` (issue #5631) — a REJECTION PROBE, not a live route: the
 *   test account is not onboarded to Oracle Database@AWS, so no ODB network can
 *   exist. Under `CDKD_TEST_ODB_PROBE=true` the stack adds a route targeting a
 *   well-formed but nonexistent ODB network ARN; the deploy is expected to FAIL
 *   with EC2's `InvalidOdbNetworkArn.NotFound`, which proves the field reached
 *   `CreateRoute` (EC2 validates the ARN before the route table).
 *
 * Phase 2 (CDKD_TEST_UPDATE=true) swaps the prefix-list route's target from
 * the Internet Gateway to the Transit Gateway, driving updateRoute's
 * in-place ReplaceRoute (issue #5068) through the prefix-list destination form,
 * and swaps the VPN gateway attachment to a second VPN gateway in place
 * (issue #5216).
 */
export class Ec2RouteTargetsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: '10.50.0.0/16',
      tags: [{ key: 'Name', value: 'cdkd-route-targets-vpc' }],
    });

    // An unattached ACL exercises an out-of-band address-family swap (#8266).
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
        // go-to-k/cdkd#7007: the UPDATE adds an entry in place, which bumps the
        // list's read-only Version.
        ...(isUpdate ? [{ cidr: '10.101.0.0/16', description: 'integ test 7007' }] : []),
      ],
      tags: [{ key: 'Name', value: 'cdkd-route-targets-pl' }],
    });
    // go-to-k/cdkd#7007: a reader of the prefix list's Version, which an
    // in-place entries edit moves.
    // The integer is joined into a string: SSM takes no number, and cdkd
    // sends a resolved scalar as is.
    new ssm.CfnParameter(this, 'PrefixListVersionReader', {
      name: 'cdkd-route-targets-pl-version',
      type: 'String',
      value: cdk.Fn.join('', ['v', cdk.Token.asString(prefixList.getAtt('Version'))]),
    });

    const tgw = new ec2.CfnTransitGateway(this, 'Tgw', {
      // #8040: tags alone leave CloudFormation's modify request empty.
      // Adding a CIDR gives it a real option even without a description.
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

    // Route 1: prefix-list DESTINATION. Phase 1 targets the IGW; Phase 2
    // swaps the target to the Transit Gateway (one ReplaceRoute under the
    // unchanged `rtb|pl-...` physicalId).
    const plRoute = new ec2.CfnRoute(this, 'PrefixListRoute', {
      routeTableId: routeTable.ref,
      destinationPrefixListId: prefixList.attrPrefixListId,
      ...(isUpdate ? { transitGatewayId: tgw.ref } : { gatewayId: igw.ref }),
    });
    // A route to an IGW needs the gateway attached; a route to a TGW needs
    // the attachment available. Depend on both so either phase's target is
    // resolvable when CreateRoute fires.
    plRoute.addDependency(igwAttachment);
    plRoute.addDependency(tgwAttachment);

    // Route 2: Transit Gateway TARGET with a plain CIDR destination.
    const tgwRoute = new ec2.CfnRoute(this, 'TgwRoute', {
      routeTableId: routeTable.ref,
      destinationCidrBlock: '10.200.0.0/16',
      transitGatewayId: tgw.ref,
    });
    tgwRoute.addDependency(tgwAttachment);

    // DescribeRouteTables returns both the instance and its primary ENI.
    // Only the declared target can go back to ReplaceRoute (#8266).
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

    // Issue #2762: a VPN gateway attached to the same VPC (a VPC takes one
    // internet gateway AND one VPN gateway). No VPN connection, so the gateway
    // is free. The route through it needs the attachment `attached`, which is
    // what the provider's post-attach wait buys.
    const vgw = new ec2.CfnVPNGateway(this, 'Vgw', {
      type: 'ipsec.1',
      tags: [{ key: 'Name', value: 'cdkd-route-targets-vgw' }],
    });
    // Phase 2 (go-to-k/cdkd#5216) swaps the attachment to a second VPN
    // gateway: an in-place update in CloudFormation ("No interruption"). The
    // route below keeps targeting the first gateway, which AWS leaves in the
    // table as a blackhole route; nothing here needs it to carry traffic.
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

    // Issue #5631: the rejection probe (see the class comment). Never created,
    // so no later phase removes it; the destination is unused elsewhere.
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
    // go-to-k/cdkd#7009: CloudFormation answers `IGW` / `VGW` (measured); cdkd used to
    // serve the composite physical id. The swap phase re-reads it in the same deploy.
    new cdk.CfnOutput(this, 'IgwAttachmentType', { value: igwAttachment.attrAttachmentType });
    new cdk.CfnOutput(this, 'VgwAttachmentType', { value: vgwAttachment.attrAttachmentType });
  }
}
