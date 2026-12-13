import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';

/**
 * EC2/VPC example stack
 *
 * Demonstrates:
 * - VPC creation with public subnet (1 AZ, no NAT gateways for cost saving)
 * - Security Group with ingress rule and explicit egress rule
 * - Resource dependencies (Security Group depends on VPC)
 * - Network ACL with custom ingress/egress rules
 * - Elastic IP address
 * - VPC Gateway Endpoint (S3)
 * - Launch Template
 * - Removal of the VPC DNS attributes (CDKD_TEST_REMOVAL, issue #1160)
 * - An in-place NACL entry rule change in the same deploy (issue #5070)
 * - In-place tag changes on the IGW, public RouteTable and NACL (issue #5448)
 * - VPC InstanceTenancy dedicated -> default in place, default -> dedicated replaced (issue #5449)
 * - VpcEncryptionControl on CreateVpc, on the SDK path (issue #5633)
 * - A private hosted zone whose `VPCs` the removal phase drops (issue #1160)
 * - A network interface that gains a secondary private address in place (issue #7099)
 * - Routes whose destinations the template spells non-canonically, drift-clean (issue #7980)
 * - Cloud-Control-routed CIDRs spelled non-canonically, drift-clean with no observed baseline (issue #7985)
 * - Fn::GetAtt for outputs (VPC ID, Security Group ID, Subnet IDs, NACL ID, EIP, Launch Template)
 *
 * Note: No EC2 instances are created to avoid costs.
 * This stack only provisions networking resources (VPC, Subnet, Security Group, NACL, EIP, VPC Endpoint, Launch Template).
 *
 * covers: AWS::EC2::NetworkAclEntry
 * covers: AWS::Route53::HostedZone
 * covers: AWS::EC2::SubnetNetworkAclAssociation
 * covers: AWS::EC2::NetworkInterface
 */
export class Ec2VpcStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // REMOVAL phase (issue #1160): both VPCs drop EnableDnsHostnames and
    // EnableDnsSupport. CloudFormation resets each to the VPC default
    // (hostnames off, support on), while ModifyVpcAttribute changes only the
    // attribute it is sent, so cdkd used to keep the old values.
    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';

    // Create VPC with 1 AZ and no NAT gateways (cost saving)
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
        },
      ],
    });

    // The L2 VPC sets hostnames on (non-default) and support on.
    const cfnVpc = vpc.node.defaultChild as ec2.CfnVPC;
    if (isRemoval) {
      cfnVpc.addPropertyDeletionOverride('EnableDnsHostnames');
      cfnVpc.addPropertyDeletionOverride('EnableDnsSupport');
    }

    // A second, bare VPC with DNS support off (non-default), so the removal
    // phase also reaches the support reset. No subnets, no cost.
    const dnsOffVpc = new ec2.CfnVPC(this, 'DnsOffVpc', {
      cidrBlock: '10.1.0.0/16',
      ...(isRemoval ? {} : { enableDnsHostnames: false, enableDnsSupport: false }),
    });

    // Issue #5449: two bare VPCs whose InstanceTenancy the removal phase
    // changes. CloudFormation (measured, us-east-1) changes dedicated -> default
    // in place, here by dropping the property, and creates a new VPC for
    // default -> dedicated. No subnets or instances, so no dedicated-tenancy
    // charge.
    const tenancyDownVpc = new ec2.CfnVPC(this, 'TenancyDownVpc', {
      cidrBlock: '10.2.0.0/16',
      ...(isRemoval ? {} : { instanceTenancy: 'dedicated' }),
    });
    const tenancyUpVpc = new ec2.CfnVPC(this, 'TenancyUpVpc', {
      cidrBlock: '10.3.0.0/16',
      instanceTenancy: isRemoval ? 'dedicated' : 'default',
    });

    // go-to-k/cdkd#5633: a bare VPC whose encryption control rides CreateVpc
    // on the SDK path. `enforce` is what makes AWS report the exclusions back
    // (a `monitor` control reports none; measured us-east-1), and the
    // internet-gateway exclusion is the non-default value verify.sh reads.
    // Create-only, so it is unchanged in every phase. A property override,
    // so the fixture does not depend on the aws-cdk-lib version that typed it.
    const encryptedVpc = new ec2.CfnVPC(this, 'EncryptedVpc', { cidrBlock: '10.4.0.0/16' });
    encryptedVpc.addPropertyOverride('VpcEncryptionControl', {
      Mode: 'enforce',
      InternetGatewayExclusion: 'enable',
    });

    // Issue #1160: a private hosted zone on the main VPC. The removal phase
    // drops `VPCs` whole. CloudFormation keeps every association (A/B,
    // us-east-1), so cdkd sends no DisassociateVPCFromHostedZone and warns
    // instead. The zone stays private on the VPC until destroy.
    const privateZone = new route53.CfnHostedZone(this, 'PrivateZone', {
      name: 'cdkd-test-ec2-vpc.internal',
      ...(isRemoval ? {} : { vpcs: [{ vpcId: vpc.vpcId, vpcRegion: this.region }] }),
    });

    // Create Security Group with HTTP ingress rule
    const securityGroup = new ec2.SecurityGroup(this, 'WebSecurityGroup', {
      vpc,
      description: 'Allow HTTP traffic from anywhere',
      allowAllOutbound: true,
    });

    securityGroup.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(80),
      'Allow HTTP from anywhere'
    );

    // VPC Flow Log (to CloudWatch Logs). The log group is explicit with
    // RemovalPolicy.DESTROY so the fixture is self-cleaning: the CDK-default
    // auto-created log group carries DeletionPolicy: Retain and leaked one
    // log group per integ run (issue 1241). Retain semantics are covered by
    // the dedicated deletion-policy-retain fixture.
    const flowLogGroup = new logs.LogGroup(this, 'VpcFlowLogGroup', {
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const flowLog = new ec2.FlowLog(this, 'VpcFlowLog', {
      resourceType: ec2.FlowLogResourceType.fromVpc(vpc),
      destination: ec2.FlowLogDestination.toCloudWatchLogs(flowLogGroup),
    });

    // Custom Network ACL
    const nacl = new ec2.NetworkAcl(this, 'CustomNacl', {
      vpc,
      subnetSelection: { subnetType: ec2.SubnetType.PUBLIC },
    });

    // The same deploy (CDKD_TEST_REMOVAL) changes this entry's action and CIDR,
    // both "Update requires: No interruption" in CloudFormation: one in-place
    // ReplaceNetworkAclEntry under the unchanged `acl|100|false` physicalId,
    // never a delete + create (issue #5070).
    nacl.addEntry('AllowHTTPIn', {
      cidr: isRemoval ? ec2.AclCidr.ipv4('10.0.0.0/8') : ec2.AclCidr.anyIpv4(),
      ruleNumber: 100,
      traffic: ec2.AclTraffic.tcpPort(80),
      direction: ec2.TrafficDirection.INGRESS,
      ruleAction: isRemoval ? ec2.Action.DENY : ec2.Action.ALLOW,
    });

    nacl.addEntry('AllowAllOut', {
      cidr: ec2.AclCidr.anyIpv4(),
      ruleNumber: 100,
      traffic: ec2.AclTraffic.allTraffic(),
      direction: ec2.TrafficDirection.EGRESS,
    });

    // Issue #5448: the same deploy (CDKD_TEST_REMOVAL) changes one tag and
    // drops another on the InternetGateway, the public RouteTable and the
    // custom NACL. CloudFormation applies both in place (a raw change set
    // reads Modify / Replacement False for each); cdkd refused the update.
    const tagged = [
      vpc.node.findChild('IGW') as ec2.CfnInternetGateway,
      vpc.publicSubnets[0]!.node.findChild('RouteTable') as ec2.CfnRouteTable,
      nacl.node.defaultChild as ec2.CfnNetworkAcl,
    ];
    for (const resource of tagged) {
      cdk.Tags.of(resource).add('cdkd-5448', isRemoval ? 'two' : 'one');
      if (!isRemoval) cdk.Tags.of(resource).add('cdkd-5448-gone', 'x');
    }

    // go-to-k/cdkd#7099: the removal phase adds a secondary private address
    // to this interface. Cloud Control reports that change SUCCESS without
    // applying it; CloudFormation applies it in place (measured, us-east-1),
    // and so does cdkd, through EC2 AssignPrivateIpAddresses. The interface
    // has no SDK provider, so it is created and updated through Cloud Control.
    // The public subnet is 10.0.0.0/24 (the VPC's first /24).
    // CDKD_TEST_ENI_UNASSIGN (a later phase, on top of CDKD_TEST_REMOVAL)
    // drops the secondary again, so the EC2 UnassignPrivateIpAddresses path
    // runs live too. The event window below also switches back in that phase.
    const eniUnassign = process.env.CDKD_TEST_ENI_UNASSIGN === 'true';
    new ec2.CfnNetworkInterface(this, 'SecondaryIpEni', {
      subnetId: vpc.publicSubnets[0]!.subnetId,
      description: 'cdkd integ ec2-vpc (issue #7099)',
      privateIpAddresses: [
        { privateIpAddress: '10.0.0.200', primary: true },
        ...(isRemoval && !eniUnassign ? [{ privateIpAddress: '10.0.0.201', primary: false }] : []),
      ],
    });

    // A whole PrivateIpAddresses removal keeps the primary, but releases
    // the previously declared secondary in phase 2 (#8040).
    new ec2.CfnNetworkInterface(this, 'RemovedListEni', {
      subnetId: vpc.publicSubnets[0]!.subnetId,
      ...(!isRemoval && {
        privateIpAddresses: [
          { privateIpAddress: '10.0.0.210', primary: true },
          { privateIpAddress: '10.0.0.211', primary: false },
        ],
      }),
    });

    // Either event-window schedule may be removed when the other takes
    // its place. Switch back in phase 2b. No targets are associated.
    new ec2.CfnInstanceEventWindow(this, 'ScheduleWindow',
      isRemoval && !eniUnassign
        ? { cronExpression: '* 0-4,20-23 * * 1,5' }
        : { timeRanges: [{ startWeekDay: 'monday', endWeekDay: 'monday', startHour: 3, endHour: 10 }] }
    );

    // Keep automatic allocations off SecondaryIpEni's subnet. A delegated
    // /28 can otherwise claim its fixed .200 and .201 before it is created.
    const allocationSubnet = new ec2.CfnSubnet(this, 'AllocationSubnet', {
      vpcId: vpc.vpcId,
      cidrBlock: '10.0.1.0/24',
      ipv6CidrBlock: cdk.Fn.select(0, cdk.Fn.cidr(cdk.Fn.select(0, vpc.vpcIpv6CidrBlocks), 1, '64')),
    });
    // #8040: removing a count must unassign the prefix on the same ENI.
    // Removing connection tracking settings, in contrast, replaces the ENI.
    new ec2.CfnNetworkInterface(this, 'PrefixEni', {
      subnetId: allocationSubnet.ref,
      ...(!isRemoval && { ipv4PrefixCount: 1 }),
    });
    new ec2.CfnNetworkInterface(this, 'TrackingEni', {
      subnetId: allocationSubnet.ref,
      ...(!isRemoval && {
        connectionTrackingSpecification: {
          tcpEstablishedTimeout: 600,
          udpTimeout: 45,
          udpStreamTimeout: 120,
        },
      }),
    });

    // go-to-k/cdkd#7980: two routes whose destinations the template spells
    // non-canonically. CreateRoute accepts both and EC2 stores
    // `10.99.0.0/24` / `2001:db8::/64` (measured us-east-1), while the route
    // id keeps the template's spelling; `cdkd drift` must read them back
    // clean, not deleted. The IPv6 route needs an IPv6 block on the VPC (an
    // Amazon-provided /56, free). Unchanged in every phase.
    const ipv6Block = new ec2.CfnVPCCidrBlock(this, 'Ipv6Block', {
      vpcId: vpc.vpcId,
      amazonProvidedIpv6CidrBlock: true,
    });
    const publicRouteTableId = vpc.publicSubnets[0]!.routeTable.routeTableId;
    // A route to the IGW needs it ATTACHED, as the L2's default route does.
    const igwAttachment = vpc.node.findChild('VPCGW') as ec2.CfnVPCGatewayAttachment;
    const v4Route = new ec2.CfnRoute(this, 'NonCanonicalRouteV4', {
      routeTableId: publicRouteTableId,
      destinationCidrBlock: '10.99.0.5/24',
      gatewayId: vpc.internetGatewayId,
    });
    v4Route.addDependency(igwAttachment);
    const v6Route = new ec2.CfnRoute(this, 'NonCanonicalRouteV6', {
      routeTableId: publicRouteTableId,
      destinationIpv6CidrBlock: '2001:DB8:0:0::5/64',
      gatewayId: vpc.internetGatewayId,
    });
    v6Route.addDependency(igwAttachment);
    v6Route.addDependency(ipv6Block);
    allocationSubnet.addDependency(ipv6Block);
    new ec2.CfnNetworkInterface(this, 'PrimaryV6Eni', {
      subnetId: allocationSubnet.ref,
      ipv6AddressCount: 1,
      ...(!isRemoval && { enablePrimaryIpv6: true }),
    });

    // go-to-k/cdkd#7985: Cloud-Control-routed types whose CIDR the template
    // spells non-canonically; Cloud Control reads each back canonical
    // (`10.97.0.0/16`, `10.0.0.128/26`, `10.96.0.0/16`, `2001:db8::/64`,
    // measured us-east-1). verify.sh drops their observed baselines and asserts
    // `cdkd drift` still reads them clean. Unchanged in every phase.
    new ec2.CfnVPCCidrBlock(this, 'NonCanonicalVpcCidr', {
      vpcId: vpc.vpcId,
      cidrBlock: '10.97.0.5/16',
    });
    new ec2.CfnSubnetCidrReservation(this, 'NonCanonicalReservation', {
      subnetId: vpc.publicSubnets[0]!.subnetId,
      cidr: '10.0.0.133/26',
      reservationType: 'explicit',
    });

    // Elastic IP
    const eip = new ec2.CfnEIP(this, 'TestEip', {
      tags: [{ key: 'Name', value: `${this.stackName}/TestEip` }],
    });

    // VPC Endpoint (S3 Gateway - free)
    vpc.addGatewayEndpoint('S3Endpoint', {
      service: ec2.GatewayVpcEndpointAwsService.S3,
    });

    // Explicit SecurityGroupEgress rule
    new ec2.CfnSecurityGroupEgress(this, 'TestEgress', {
      groupId: securityGroup.securityGroupId,
      ipProtocol: 'tcp',
      fromPort: 443,
      toPort: 443,
      cidrIp: '0.0.0.0/0',
      description: 'Allow HTTPS outbound',
    });
    // go-to-k/cdkd#7985: see NonCanonicalVpcCidr.
    new ec2.CfnSecurityGroupEgress(this, 'NonCanonicalEgressV6', {
      groupId: securityGroup.securityGroupId,
      ipProtocol: 'tcp',
      fromPort: 8444,
      toPort: 8444,
      cidrIpv6: '2001:DB8:0:0::5/64',
    });
    new ec2.CfnSecurityGroupEgress(this, 'NonCanonicalEgressV4', {
      groupId: securityGroup.securityGroupId,
      ipProtocol: 'tcp',
      fromPort: 8443,
      toPort: 8443,
      cidrIp: '10.96.0.5/16',
    });

    // Launch Template
    const launchTemplate = new ec2.LaunchTemplate(this, 'TestLaunchTemplate', {
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.MICRO),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
    });

    // Outputs
    new cdk.CfnOutput(this, 'VpcId', {
      value: vpc.vpcId,
      description: 'VPC ID',
    });

    new cdk.CfnOutput(this, 'DnsOffVpcId', {
      value: dnsOffVpc.ref,
      description: 'DNS-support-off VPC ID (issue #1160 removal phase)',
    });

    new cdk.CfnOutput(this, 'TenancyVpcIds', {
      value: cdk.Fn.join(',', [tenancyDownVpc.ref, tenancyUpVpc.ref]),
      description: 'InstanceTenancy VPC IDs (issue #5449 removal phase)',
    });

    new cdk.CfnOutput(this, 'PrivateZoneId', {
      value: privateZone.ref,
      description: 'Private hosted zone ID (issue #1160 removal phase)',
    });

    new cdk.CfnOutput(this, 'SecurityGroupId', {
      value: securityGroup.securityGroupId,
      description: 'Security Group ID',
    });

    new cdk.CfnOutput(this, 'PublicSubnetIds', {
      value: vpc.publicSubnets.map((s) => s.subnetId).join(','),
      description: 'Public Subnet IDs',
    });

    new cdk.CfnOutput(this, 'FlowLogId', {
      value: flowLog.flowLogId,
      description: 'VPC Flow Log ID',
    });

    new cdk.CfnOutput(this, 'NaclId', {
      value: nacl.networkAclId,
      description: 'Custom Network ACL ID',
    });

    new cdk.CfnOutput(this, 'EipAllocationId', {
      value: eip.attrAllocationId,
      description: 'Elastic IP Allocation ID',
    });

    new cdk.CfnOutput(this, 'LaunchTemplateId', {
      value: launchTemplate.launchTemplateId!,
      description: 'Launch Template ID',
    });
  }
}
