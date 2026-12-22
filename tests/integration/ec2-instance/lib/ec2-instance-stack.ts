import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * The instance is a raw L1 on purpose: emit only SDK-handled top-level props so it stays on the
 * SDK provider path.
 */
export class Ec2InstanceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';
    const isUpdate5446 = process.env.CDKD_TEST_UPDATE_5446 === 'true';
    const withIpReader = process.env.CDKD_TEST_IP_READER === 'true';
    const datMode = process.env.CDKD_TEST_DAT;
    const dnsMode = process.env.CDKD_TEST_DNS_5630;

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

    const securityGroup = new ec2.SecurityGroup(this, 'InstanceSG', {
      vpc,
      description: 'Security group for EC2 instance',
      allowAllOutbound: true,
    });

    securityGroup.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(22),
      'Allow SSH from anywhere'
    );

    const updateSecurityGroup = new ec2.SecurityGroup(this, 'InstanceSG5446', {
      vpc,
      description: 'cdkd ec2-instance integ (issue #5446): the group Phase 1h moves the instance to',
      allowAllOutbound: true,
    });

    // t3 supports spread placement groups, not cluster.
    const placementGroup = new ec2.CfnPlacementGroup(this, 'PlacementGroup5630', {
      strategy: 'spread',
    });

    const ami = ec2.MachineImage.latestAmazonLinux2023().getImage(this).imageId;

    const ssmRole = new iam.Role(this, 'SsmRole5630', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'cdkd ec2-instance integ (issue #5630): the SsmAssociations instance role',
    });
    const ssmProfile = new iam.CfnInstanceProfile(this, 'SsmProfile5630', {
      roles: [ssmRole.roleName],
    });
    const asyncProfile = new iam.CfnInstanceProfile(this, 'AsyncProfile7132', {
      roles: [ssmRole.roleName],
    });
    const asyncMode = process.env.CDKD_TEST_ASYNC_7132;

    const instance = new ec2.CfnInstance(this, 'Instance', {
      imageId: ami,
      instanceType: isUpdate5446 ? 't3.small' : 't3.micro',
      subnetId: vpc.publicSubnets[0].subnetId,
      // availabilityZone is emitted on purpose to cover the Placement.AvailabilityZone create
      // path.
      availabilityZone: vpc.publicSubnets[0].availabilityZone,
      securityGroupIds: [
        isUpdate5446 ? updateSecurityGroup.securityGroupId : securityGroup.securityGroupId,
      ],
      ...(isUpdate5446 ? { userData: cdk.Fn.base64('#!/bin/bash\necho cdkd-5446\n') } : {}),
      ...(datMode === 'remove'
        ? {}
        : { instanceInitiatedShutdownBehavior: isUpdate5446 ? 'stop' : 'terminate' }),
      // PrivateIpAddress, PlacementGroupName and Tenancy are replacing properties: keep them
      // identical in every phase.
      ...(isUpdate5446 ? {} : { sourceDestCheck: false }),
      privateIpAddress: '10.0.0.200',
      placementGroupName: placementGroup.ref,
      tenancy: 'default',
      // HostnameType must stay declared in every phase: removing it is refused, as resetting it
      // needs a stop.
      privateDnsNameOptions: !isUpdate5446
        ? datMode === 'remove'
          ? { hostnameType: 'resource-name' }
          : { hostnameType: 'resource-name', enableResourceNameDnsARecord: true }
        : dnsMode === 'hostname'
          ? { hostnameType: 'resource-name', enableResourceNameDnsARecord: true }
          : dnsMode === 'flag'
            ? { hostnameType: 'ip-name', enableResourceNameDnsARecord: true }
            : { hostnameType: 'ip-name', enableResourceNameDnsARecord: false },
      ...(datMode === 'remove'
        ? { tags: [{ key: 'Cdkd8006Reset', value: 'lands' }] }
        : { disableApiTermination: datMode !== 'false' }),
      ...(isRemoval
        ? {}
        : {
            metadataOptions: {
              httpTokens: 'required',
              httpEndpoint: 'enabled',
              // Non-default on purpose (AL2023 defaults to 2), so the removal phase can tell KEEP
              // from a reset.
              httpPutResponseHopLimit: 3,
            },
            monitoring: true,
            creditSpecification: { cpuCredits: 'standard' },
          }),
      // Must come after the removal spread so it wins.
      ...(asyncMode === undefined
        ? {}
        : {
            monitoring: asyncMode === 'on',
            metadataOptions: {
              httpTokens: 'required',
              httpEndpoint: 'enabled',
              httpPutResponseHopLimit: asyncMode === 'on' ? 4 : 5,
            },
            iamInstanceProfile: asyncMode === 'on' ? ssmProfile.ref : asyncProfile.ref,
          }),
      // Must stay declared: removing it is refused (the default depends on instance type and needs
      // a stop).
      ebsOptimized: !isUpdate5446,
    });

    new cdk.CfnOutput(this, 'InstanceId', {
      value: instance.ref,
      description: 'EC2 Instance ID',
    });

    new cdk.CfnOutput(this, 'PublicIp', {
      value: instance.attrPublicIp,
      description: 'EC2 Instance Public IP',
    });

    if (withIpReader) {
      const ipReader = new ssm.CfnParameter(this, 'PublicIpReader5446', {
        type: 'String',
        value: instance.attrPublicIp,
        description: 'cdkd ec2-instance integ (issue #5446): reads Fn::GetAtt Instance.PublicIp',
      });
      new cdk.CfnOutput(this, 'IpReaderParamName', {
        value: ipReader.ref,
        description: 'The SSM parameter reading the instance public IP (issue #5446)',
      });
      const dnsReader = new ssm.CfnParameter(this, 'PrivateDnsNameReader5630', {
        type: 'String',
        value: instance.attrPrivateDnsName,
        description: 'cdkd ec2-instance integ (issue #5630): reads Fn::GetAtt Instance.PrivateDnsName',
      });
      new cdk.CfnOutput(this, 'DnsReaderParamName', {
        value: dnsReader.ref,
        description: 'The SSM parameter reading the instance private DNS name (issue #5630)',
      });
    }

    new cdk.CfnOutput(this, 'PrivateIp', {
      value: instance.attrPrivateIp,
      description: 'EC2 Instance Private IP',
    });

    new cdk.CfnOutput(this, 'UpdateSgId', {
      value: updateSecurityGroup.securityGroupId,
      description: 'The group verify.sh Phase 1h moves the instance to (issue #5446)',
    });

    new cdk.CfnOutput(this, 'VpcId', {
      value: vpc.vpcId,
      description: 'VPC ID',
    });

    const ebsKey = new kms.Key(this, 'EbsKey', {
      description: 'cdkd ec2-instance integ (issue #5445): EBS data volume CMK',
      pendingWindow: cdk.Duration.days(7),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const dot7905 = process.env.CDKD_TEST_DOT_7905;
    const publicInstance = new ec2.CfnInstance(this, 'PublicInstance', {
      imageId: ami,
      instanceType: 't3.nano',
      availabilityZone: vpc.publicSubnets[0].availabilityZone,
      // gp3 caps IOPS at 500/GiB; CFN's Ebs has no Throughput. Hibernation needs an encrypted root
      // volume large enough for RAM.
      cpuOptions: { coreCount: 1, threadsPerCore: 1 },
      hibernationOptions: { configured: true },
      propagateTagsToVolumeOnCreation: true,
      tags: [
        { key: 'Cdkd5630Propagate', value: 'volume-tag' },
        ...(dot7905 === 'remove' ? [{ key: 'Cdkd7905Refused', value: 'must-not-land' }] : []),
      ],
      blockDeviceMappings: [
        {
          deviceName: '/dev/xvda',
          ebs: { encrypted: true, volumeType: 'gp3', volumeSize: 8, deleteOnTermination: true },
        },
        {
          deviceName: '/dev/sdf',
          ebs: {
            encrypted: true,
            kmsKeyId: ebsKey.keyArn,
            volumeType: 'gp3',
            volumeSize: 8,
            iops: 3500,
            ...(dot7905 === 'remove' ? {} : { deleteOnTermination: dot7905 !== 'false' }),
          },
        },
      ],
      networkInterfaces: [
        {
          deviceIndex: '0',
          associatePublicIpAddress: true,
          subnetId: vpc.publicSubnets[0].subnetId,
          groupSet: [securityGroup.securityGroupId],
          deleteOnTermination: true,
          description: 'cdkd-8510-ni',
        },
      ],
    });

    // Launch after the main instance, or this one could be auto-assigned its fixed 10.0.0.200.
    publicInstance.addDependency(instance);

    new cdk.CfnOutput(this, 'PublicInstanceId', {
      value: publicInstance.ref,
      description: 'NetworkInterfaces-shaped EC2 Instance ID (issue #1281)',
    });

    new cdk.CfnOutput(this, 'PlacementGroupName', {
      value: placementGroup.ref,
      description: 'The spread placement group the main instance launches in (issue #5630)',
    });

    const ipv6Block = new ec2.CfnVPCCidrBlock(this, 'Ipv6Block5630', {
      vpcId: vpc.vpcId,
      amazonProvidedIpv6CidrBlock: true,
    });
    const v6Subnet64 = cdk.Fn.select(
      0,
      cdk.Fn.cidr(cdk.Fn.select(0, vpc.vpcIpv6CidrBlocks), 1, '64')
    );
    // cdkd writes the Fn::Cidr result uncompressed, so a zero fourth hextet still yields four
    // fields.
    const v6Hextets = cdk.Fn.split(':', v6Subnet64);
    const v6Prefix = cdk.Fn.join(':', [0, 1, 2, 3].map((i) => cdk.Fn.select(i, v6Hextets)));
    const ipv6Subnet = new ec2.CfnSubnet(this, 'Ipv6Subnet5630', {
      vpcId: vpc.vpcId,
      availabilityZone: vpc.publicSubnets[0].availabilityZone,
      cidrBlock: '10.0.255.0/24',
      ipv6CidrBlock: v6Subnet64,
    });
    ipv6Subnet.addDependency(ipv6Block);
    const ipv6Address = cdk.Fn.join('', [v6Prefix, '::77']);
    // Use an override: CfnInstanceProps lacks availabilityZoneId and would silently drop it. EC2
    // refuses it beside AvailabilityZone.
    const ipv6CountInstance = new ec2.CfnInstance(this, 'Ipv6CountInstance5630', {
      imageId: ami,
      instanceType: 't3.nano',
      subnetId: ipv6Subnet.ref,
      ipv6AddressCount: 1,
    });
    ipv6CountInstance.addPropertyOverride('AvailabilityZoneId', ipv6Subnet.attrAvailabilityZoneId);
    const ipv6AddressInstance = new ec2.CfnInstance(this, 'Ipv6AddressInstance5630', {
      imageId: ami,
      instanceType: 't3.nano',
      subnetId: ipv6Subnet.ref,
      ipv6Addresses: [{ ipv6Address: ipv6Address }],
    });
    new cdk.CfnOutput(this, 'Ipv6CountInstanceId', {
      value: ipv6CountInstance.ref,
      description: 'The instance launched with Ipv6AddressCount 1 (issue #5630)',
    });
    new cdk.CfnOutput(this, 'Ipv6AddressInstanceId', {
      value: ipv6AddressInstance.ref,
      description: 'The instance launched with a fixed Ipv6Addresses entry (issue #5630)',
    });
    new cdk.CfnOutput(this, 'Ipv6AddressExpected', {
      value: ipv6Address,
      description: 'The address Ipv6AddressInstance5630 must hold (issue #5630)',
    });

    const launchTemplate = new ec2.CfnLaunchTemplate(this, 'LaunchTemplate5630', {
      launchTemplateData: {
        imageId: ami,
        instanceType: 't3.nano',
        tagSpecifications: [
          {
            resourceType: 'instance',
            tags: [{ key: 'Cdkd5630Lt', value: 'from-template' }],
          },
        ],
      },
    });
    const volumeA = new ec2.CfnVolume(this, 'LtVolumeA5630', {
      availabilityZone: vpc.publicSubnets[0].availabilityZone,
      size: 1,
      volumeType: 'gp3',
    });
    const volumesRemoved = process.env.CDKD_TEST_VOLUMES_5630 === 'removed';
    const volumeB = volumesRemoved
      ? undefined
      : new ec2.CfnVolume(this, 'LtVolumeB5630', {
          availabilityZone: vpc.publicSubnets[0].availabilityZone,
          size: 1,
          volumeType: 'gp3',
        });
    const ltInstance = new ec2.CfnInstance(this, 'LtInstance5630', {
      launchTemplate: {
        launchTemplateId: launchTemplate.ref,
        version: launchTemplate.attrLatestVersionNumber,
      },
      subnetId: vpc.publicSubnets[0].subnetId,
      volumes:
        volumeB === undefined
          ? undefined
          : !isUpdate5446
            ? [{ device: '/dev/sdf', volumeId: volumeA.ref }]
            : dnsMode !== undefined
              ? [{ device: '/dev/sdh', volumeId: volumeB.ref }]
              : [{ device: '/dev/sdg', volumeId: volumeB.ref }],
    });
    // The volume must be destroyed after the instance: DeleteVolume refuses an attached volume.
    ltInstance.addDependency(volumeA);
    new cdk.CfnOutput(this, 'LtInstanceId', {
      value: ltInstance.ref,
      description: 'The instance launched from LaunchTemplate5630 (issue #5630)',
    });
    new cdk.CfnOutput(this, 'LaunchTemplateId', {
      value: launchTemplate.ref,
      description: 'The launch template LtInstance5630 launches from (issue #5630)',
    });
    new cdk.CfnOutput(this, 'LtVolumeAId', {
      value: volumeA.ref,
      description: 'Attached at /dev/sdf before Phase 1h, detached by it (issue #5630)',
    });
    if (volumeB !== undefined) {
      new cdk.CfnOutput(this, 'LtVolumeBId', {
        value: volumeB.ref,
        description: 'Attached at /dev/sdg by Phase 1h (issue #5630)',
      });
    }

    // License config is permanent: License Manager counts terminated instances for an hour+.
    // Instance-id CreateAssociation refuses schema 2.2 documents.
    const licenseArn = process.env.CDKD_TEST_LICENSE_ARN;
    if (!licenseArn) {
      throw new Error('CDKD_TEST_LICENSE_ARN is required (verify.sh sets it; issue #5630)');
    }
    const ssmMode = process.env.CDKD_TEST_SSM_5630;
    const ssmCommand =
      ssmMode === undefined
        ? 'echo cdkd-5630-a'
        : ssmMode === 'params'
          ? 'echo cdkd-5630-b'
          : 'echo cdkd-5630-c';
    const ssmInstance = new ec2.CfnInstance(this, 'SsmInstance5630', {
      imageId: ami,
      instanceType: 't3.nano',
      subnetId: vpc.publicSubnets[0].subnetId,
      iamInstanceProfile: ssmProfile.ref,
      ...(ssmMode === 'unlicensed'
        ? {}
        : { licenseSpecifications: [{ licenseConfigurationArn: licenseArn }] }),
      ...(ssmMode === 'removed'
        ? {}
        : {
            ssmAssociations: [
              {
                documentName: 'AWS-RunShellScript',
                associationParameters: [{ key: 'commands', value: [ssmCommand] }],
              },
            ],
          }),
    });
    new cdk.CfnOutput(this, 'SsmInstanceId', {
      value: ssmInstance.ref,
      description: 'The instance with LicenseSpecifications and SsmAssociations (issue #5630)',
    });
    new cdk.CfnOutput(this, 'SsmProfileArn', {
      value: ssmProfile.attrArn,
      description: 'The profile Phase 1p associates with the main instance (go-to-k/cdkd#7132)',
    });
    new cdk.CfnOutput(this, 'AsyncProfileArn', {
      value: asyncProfile.attrArn,
      description: 'The profile Phase 1q swaps the main instance to (go-to-k/cdkd#7132)',
    });

    // EC2 refuses EnclaveOptions on t3; c6a.xlarge is the cheapest x86 type with 4 vCPUs and
    // enclave support.
    const enclaveInstance = new ec2.CfnInstance(this, 'EnclaveInstance5630', {
      imageId: ami,
      instanceType: 'c6a.xlarge',
      subnetId: vpc.publicSubnets[0].subnetId,
      enclaveOptions: { enabled: true },
    });
    new cdk.CfnOutput(this, 'EnclaveInstanceId', {
      value: enclaveInstance.ref,
      description: 'The instance launched with EnclaveOptions.Enabled (issue #5630)',
    });

    new cdk.CfnOutput(this, 'EbsKeyArn', {
      value: ebsKey.keyArn,
      description: 'CMK the #5445 data volume must be encrypted with',
    });

    // No vpcId on purpose (lands in the default VPC). verify.sh's teardown sweeps by this
    // GroupName.
    const defaultVpcSg = new ec2.CfnSecurityGroup(this, 'DefaultVpcSg', {
      groupDescription: 'cdkd ec2-instance integ (issue #3097): declared without VpcId',
      groupName: 'CdkdEc2InstanceIntegDefaultVpcSg',
    });

    new cdk.CfnOutput(this, 'DefaultVpcSgVpcId', {
      value: defaultVpcSg.attrVpcId,
      description: 'VpcId of a security group declared without one (issue #3097)',
    });
  }
}
