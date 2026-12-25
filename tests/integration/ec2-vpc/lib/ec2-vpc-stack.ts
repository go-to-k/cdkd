import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';

/**
 * covers: AWS::EC2::NetworkAclEntry
 * covers: AWS::Route53::HostedZone
 * covers: AWS::EC2::SubnetNetworkAclAssociation
 * covers: AWS::EC2::NetworkInterface
 */
export class Ec2VpcStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';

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

    const cfnVpc = vpc.node.defaultChild as ec2.CfnVPC;
    if (isRemoval) {
      cfnVpc.addPropertyDeletionOverride('EnableDnsHostnames');
      cfnVpc.addPropertyDeletionOverride('EnableDnsSupport');
    }

    const dnsOffVpc = new ec2.CfnVPC(this, 'DnsOffVpc', {
      cidrBlock: '10.1.0.0/16',
      ...(isRemoval ? {} : { enableDnsHostnames: false, enableDnsSupport: false }),
    });

    const tenancyDownVpc = new ec2.CfnVPC(this, 'TenancyDownVpc', {
      cidrBlock: '10.2.0.0/16',
      ...(isRemoval ? {} : { instanceTenancy: 'dedicated' }),
    });
    const tenancyUpVpc = new ec2.CfnVPC(this, 'TenancyUpVpc', {
      cidrBlock: '10.3.0.0/16',
      instanceTenancy: isRemoval ? 'dedicated' : 'default',
    });

    // Only `enforce` makes AWS report exclusions back. A property override avoids depending on the
    // aws-cdk-lib version's typing.
    const encryptedVpc = new ec2.CfnVPC(this, 'EncryptedVpc', { cidrBlock: '10.4.0.0/16' });
    encryptedVpc.addPropertyOverride('VpcEncryptionControl', {
      Mode: 'enforce',
      InternetGatewayExclusion: 'enable',
    });

    const privateZone = new route53.CfnHostedZone(this, 'PrivateZone', {
      name: 'cdkd-test-ec2-vpc.internal',
      ...(isRemoval ? {} : { vpcs: [{ vpcId: vpc.vpcId, vpcRegion: this.region }] }),
    });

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

    // Explicit log group with DESTROY: CDK's auto-created one is Retain and leaks on every run.
    const flowLogGroup = new logs.LogGroup(this, 'VpcFlowLogGroup', {
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const flowLog = new ec2.FlowLog(this, 'VpcFlowLog', {
      resourceType: ec2.FlowLogResourceType.fromVpc(vpc),
      destination: ec2.FlowLogDestination.toCloudWatchLogs(flowLogGroup),
    });

    const nacl = new ec2.NetworkAcl(this, 'CustomNacl', {
      vpc,
      subnetSelection: { subnetType: ec2.SubnetType.PUBLIC },
    });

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

    const tagged = [
      vpc.node.findChild('IGW') as ec2.CfnInternetGateway,
      vpc.publicSubnets[0]!.node.findChild('RouteTable') as ec2.CfnRouteTable,
      nacl.node.defaultChild as ec2.CfnNetworkAcl,
    ];
    for (const resource of tagged) {
      cdk.Tags.of(resource).add('cdkd-5448', isRemoval ? 'two' : 'one');
      if (!isRemoval) cdk.Tags.of(resource).add('cdkd-5448-gone', 'x');
    }

    const eniUnassign = process.env.CDKD_TEST_ENI_UNASSIGN === 'true';
    new ec2.CfnNetworkInterface(this, 'SecondaryIpEni', {
      subnetId: vpc.publicSubnets[0]!.subnetId,
      description: 'cdkd integ ec2-vpc (issue #7099)',
      privateIpAddresses: [
        { privateIpAddress: '10.0.0.200', primary: true },
        ...(isRemoval && !eniUnassign ? [{ privateIpAddress: '10.0.0.201', primary: false }] : []),
      ],
    });

    new ec2.CfnNetworkInterface(this, 'RemovedListEni', {
      subnetId: vpc.publicSubnets[0]!.subnetId,
      ...(!isRemoval && {
        privateIpAddresses: [
          { privateIpAddress: '10.0.0.210', primary: true },
          { privateIpAddress: '10.0.0.211', primary: false },
        ],
      }),
    });

    new ec2.CfnInstanceEventWindow(this, 'ScheduleWindow',
      isRemoval && !eniUnassign
        ? { cronExpression: '* 0-4,20-23 * * 1,5' }
        : { timeRanges: [{ startWeekDay: 'monday', endWeekDay: 'monday', startHour: 3, endHour: 10 }] }
    );

    // Keeps automatic allocations (a delegated /28) off SecondaryIpEni's subnet, where they could
    // claim .200/.201.
    const allocationSubnet = new ec2.CfnSubnet(this, 'AllocationSubnet', {
      vpcId: vpc.vpcId,
      cidrBlock: '10.0.1.0/24',
      ipv6CidrBlock: cdk.Fn.select(0, cdk.Fn.cidr(cdk.Fn.select(0, vpc.vpcIpv6CidrBlocks), 1, '64')),
    });
    // Removing the prefix count updates the same ENI; removing connection tracking settings
    // replaces it.
    new ec2.CfnNetworkInterface(this, 'PrefixEni', {
      subnetId: allocationSubnet.ref,
      ...(!isRemoval && { ipv4PrefixCount: 1 }),
    });
    // go-to-k/cdkd#9322: AWS assigns the addresses, so the read model lists them beside the count.
    new ec2.CfnNetworkInterface(this, 'CountEni', {
      subnetId: allocationSubnet.ref,
      secondaryPrivateIpAddressCount: isRemoval ? 2 : 1,
    });
    new ec2.CfnNetworkInterface(this, 'PrefixCountEni', {
      subnetId: allocationSubnet.ref,
      ipv4PrefixCount: isRemoval ? 2 : 1,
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

    // Destinations are deliberately non-canonical (EC2 stores them canonical). The IPv6 route
    // needs the VPC's IPv6 block.
    const ipv6Block = new ec2.CfnVPCCidrBlock(this, 'Ipv6Block', {
      vpcId: vpc.vpcId,
      amazonProvidedIpv6CidrBlock: true,
    });
    const publicRouteTableId = vpc.publicSubnets[0]!.routeTable.routeTableId;
    // A route to the IGW needs it attached first.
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

    // CIDRs are deliberately non-canonical: Cloud Control reads them back canonical, and drift
    // must still be clean.
    new ec2.CfnVPCCidrBlock(this, 'NonCanonicalVpcCidr', {
      vpcId: vpc.vpcId,
      cidrBlock: '10.97.0.5/16',
    });
    new ec2.CfnSubnetCidrReservation(this, 'NonCanonicalReservation', {
      subnetId: vpc.publicSubnets[0]!.subnetId,
      cidr: '10.0.0.133/26',
      reservationType: 'explicit',
    });

    const eip = new ec2.CfnEIP(this, 'TestEip', {
      tags: [{ key: 'Name', value: `${this.stackName}/TestEip` }],
    });

    vpc.addGatewayEndpoint('S3Endpoint', {
      service: ec2.GatewayVpcEndpointAwsService.S3,
    });

    new ec2.CfnSecurityGroupEgress(this, 'TestEgress', {
      groupId: securityGroup.securityGroupId,
      ipProtocol: 'tcp',
      fromPort: 443,
      toPort: 443,
      cidrIp: '0.0.0.0/0',
      description: 'Allow HTTPS outbound',
    });
    // Deliberately non-canonical CIDR.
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

    const launchTemplate = new ec2.LaunchTemplate(this, 'TestLaunchTemplate', {
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.MICRO),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
    });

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
