import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as route53profiles from 'aws-cdk-lib/aws-route53profiles';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * verify.sh resolves both AMI ids once per run, so a mid-run AMI release replaces nothing.
 * covers: AWS::EC2::VPCGatewayAttachment
 * covers: AWS::EC2::SubnetRouteTableAssociation
 * covers: AWS::EC2::InternetGateway
 * covers: AWS::EC2::RouteTable
 * covers: AWS::EC2::Subnet
 * covers: AWS::EC2::VPC
 * covers: AWS::EC2::Route
 * covers: AWS::EC2::EIPAssociation
 * covers: AWS::EC2::EIP
 * covers: AWS::EC2::Instance
 * covers: AWS::EC2::SubnetCidrReservation
 * covers: AWS::Route53Profiles::Profile
 * covers: AWS::Route53Profiles::ProfileAssociation
 */
export class Ec2AssociationReplaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const modes = new Set((process.env.CDKD_TEST_UPDATE ?? '').split(','));
    const move = modes.has('move');
    const cidr = modes.has('cidr');
    const failAtt = modes.has('failatt');
    const failAssoc = modes.has('failassoc');
    const eip = modes.has('eip');
    const failNet = modes.has('failnet');

    const vpcA = new ec2.CfnVPC(this, 'VpcA', { cidrBlock: '10.60.0.0/16' });
    vpcA.overrideLogicalId('VpcA');
    const vpcB = new ec2.CfnVPC(this, 'VpcB', { cidrBlock: '10.61.0.0/16' });
    vpcB.overrideLogicalId('VpcB');
    const vpcC = new ec2.CfnVPC(this, 'VpcC', { cidrBlock: '10.64.0.0/16' });
    vpcC.overrideLogicalId('VpcC');
    const igwC = new ec2.CfnInternetGateway(this, 'IgwC');
    igwC.overrideLogicalId('IgwC');
    const attC = new ec2.CfnVPCGatewayAttachment(this, 'AttC', {
      vpcId: vpcC.ref,
      internetGatewayId: igwC.ref,
    });
    attC.overrideLogicalId('AttC');
    const rtC = new ec2.CfnRouteTable(this, 'RtC', { vpcId: vpcC.ref });
    rtC.overrideLogicalId('RtC');

    const igw = new ec2.CfnInternetGateway(this, 'Igw');
    igw.overrideLogicalId('Igw');
    const att = new ec2.CfnVPCGatewayAttachment(this, 'Att', {
      vpcId: (failAtt ? vpcC : move ? vpcB : vpcA).ref,
      internetGatewayId: igw.ref,
    });
    att.overrideLogicalId('Att');

    const subnet = new ec2.CfnSubnet(this, 'Subnet', {
      vpcId: vpcA.ref,
      cidrBlock: '10.60.0.0/24',
      availabilityZone: cdk.Fn.select(0, cdk.Fn.getAzs()),
    });
    subnet.overrideLogicalId('Subnet');
    const rtA = new ec2.CfnRouteTable(this, 'RtA', { vpcId: vpcA.ref });
    rtA.overrideLogicalId('RtA');
    const rtB = new ec2.CfnRouteTable(this, 'RtB', { vpcId: vpcA.ref });
    rtB.overrideLogicalId('RtB');
    const assoc = new ec2.CfnSubnetRouteTableAssociation(this, 'RtAssoc', {
      subnetId: subnet.ref,
      routeTableId: (failAssoc ? rtC : move ? rtB : rtA).ref,
    });
    assoc.overrideLogicalId('RtAssoc');

    // The association waits for it, so the refused association rolls a replaced reservation back.
    const resv = new ec2.CfnSubnetCidrReservation(this, 'Resv', {
      subnetId: subnet.ref,
      cidr: '10.60.0.64/28',
      reservationType: move && !failAssoc ? 'explicit' : 'prefix',
    });
    resv.overrideLogicalId('Resv');
    assoc.addDependency(resv);

    const profileA = new route53profiles.CfnProfile(this, 'ProfileA', { name: 'cdkd-ec2ar-a' });
    profileA.overrideLogicalId('ProfileA');
    const profileB = new route53profiles.CfnProfile(this, 'ProfileB', { name: 'cdkd-ec2ar-b' });
    profileB.overrideLogicalId('ProfileB');
    const profileAssoc = new route53profiles.CfnProfileAssociation(this, 'ProfileAssoc', {
      name: 'cdkd-ec2ar',
      profileId: (move ? profileB : profileA).ref,
      resourceId: vpcA.ref,
    });
    profileAssoc.overrideLogicalId('ProfileAssoc');

    // VpcC holds an internet gateway in every version, which an Elastic IP association needs.
    const subnetC = new ec2.CfnSubnet(this, 'SubnetC', {
      vpcId: vpcC.ref,
      cidrBlock: '10.64.0.0/24',
      availabilityZone: cdk.Fn.select(0, cdk.Fn.getAzs()),
    });
    subnetC.overrideLogicalId('SubnetC');
    const amiA = process.env.CDKD_TEST_AMI_A;
    const amiB = process.env.CDKD_TEST_AMI_B;
    const inst = new ec2.CfnInstance(this, 'Inst', {
      imageId:
        (eip ? amiB : amiA) ?? ec2.MachineImage.latestAmazonLinux2023().getImage(this).imageId,
      instanceType: 't3.nano',
      subnetId: subnetC.ref,
    });
    inst.overrideLogicalId('Inst');
    inst.addDependency(attC);
    const address = new ec2.CfnEIP(this, 'Eip', { domain: 'vpc' });
    address.overrideLogicalId('Eip');
    address.addDependency(attC);
    const eipAssoc = new ec2.CfnEIPAssociation(this, 'EipAssoc', {
      allocationId: address.attrAllocationId,
      instanceId: inst.ref,
    });
    eipAssoc.overrideLogicalId('EipAssoc');

    const net = new ec2.Vpc(this, 'Net', {
      ipAddresses: ec2.IpAddresses.cidr(
        failNet ? '10.65.0.0/16' : cidr ? '10.63.0.0/16' : '10.62.0.0/16'
      ),
      maxAzs: 1,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
    });

    if (failNet) {
      // SSM refuses the value, after all of Net was replaced.
      const boom = new ssm.CfnParameter(this, 'Boom', {
        type: 'String',
        value: 'nope',
        allowedPattern: '^[0-9]+$',
      });
      boom.node.addDependency(net);
    }

    const out = (name: string, value: string): void => {
      new cdk.CfnOutput(this, name, { value });
    };
    out('VpcAId', vpcA.ref);
    out('VpcBId', vpcB.ref);
    out('IgwId', igw.ref);
    out('SubnetId', subnet.ref);
    out('RtAId', rtA.ref);
    out('RtBId', rtB.ref);
    out('ProfileAId', profileA.ref);
    out('ProfileBId', profileB.ref);
    out('VpcCId', vpcC.ref);
    out('IgwCId', igwC.ref);
    out('InstId', inst.ref);
    out('EipAllocationId', address.attrAllocationId);
    out('NetVpcId', net.vpcId);
    out('NetIgwId', net.internetGatewayId!);
    out('NetSubnetId', net.publicSubnets[0]!.subnetId);
  }
}
