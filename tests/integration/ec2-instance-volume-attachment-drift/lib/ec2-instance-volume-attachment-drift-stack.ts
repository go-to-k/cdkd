import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';

export class Ec2InstanceVolumeAttachmentDriftStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_EC2_OMIT;
    if (phase) {
      const vpc = new ec2.CfnVPC(this, 'Network', { cidrBlock: '10.0.0.0/24' });
      const subnet = new ec2.CfnSubnet(this, 'Subnet', {
        availabilityZone: process.env.CDKD_TEST_PRIMARY_AZ,
        vpcId: vpc.ref,
        cidrBlock: '10.0.0.0/24',
      });
      const taggedVolumes = process.env.CDKD_TEST_TAGGED_VOLUMES;
      const extra = taggedVolumes
        ? new ec2.CfnVolume(this, 'Extra', {
            availabilityZone: process.env.CDKD_TEST_PRIMARY_AZ,
            size: 1,
            volumeType: 'gp3',
          })
        : undefined;
      new ec2.CfnInstance(this, 'Tagged', {
        imageId: process.env.CDKD_TEST_AMI,
        instanceType: process.env.CDKD_TEST_TAGGED_TYPE || 't3.micro',
        subnetId: subnet.ref,
        tags: [
          { key: 'Name', value: this.stackName },
          { key: 'Phase', value: phase === 'seed' ? 'seed' : 'tags' },
        ],
        propagateTagsToVolumeOnCreation: phase === 'seed' ? true : undefined,
        volumes:
          taggedVolumes === 'attach' && extra ? [{ device: '/dev/sdf', volumeId: extra.ref }] : undefined,
      });
      const armedTag = process.env.CDKD_TEST_ARMED_TAG;
      new ec2.CfnInstance(this, 'Armed', {
        imageId: process.env.CDKD_TEST_AMI,
        instanceType: 't3.micro',
        subnetId: subnet.ref,
        tags: armedTag ? [{ key: 'Phase', value: armedTag }] : undefined,
        blockDeviceMappings: [
          {
            deviceName: '/dev/xvda',
            ebs: { volumeSize: 8, volumeType: 'gp3', deleteOnTermination: true },
          },
          {
            deviceName: '/dev/sdb',
            ebs: {
              volumeSize: 1,
              volumeType: 'gp3',
              deleteOnTermination: process.env.CDKD_TEST_ARMED_SDB_DOT === 'true',
            },
          },
        ],
      });
      const volume = new ec2.CfnVolume(this, 'Replicated', {
        availabilityZone: process.env.CDKD_TEST_PRIMARY_AZ,
        size: phase === 'volume' ? 3 : 2,
        volumeType: 'gp3',
        encrypted: true,
        tags: [{ key: 'Phase', value: 'seed' }],
      });
      // The pinned L1 does not expose this property yet.
      if (phase !== 'volume') {
        volume.addPropertyOverride('MultiAvailabilityZoneConfiguration', {
          ConfigurationType: 'multi-az-1',
          StandbyAvailabilityZones: [{ AvailabilityZone: process.env.CDKD_TEST_STANDBY_AZ }],
        });
      }
      return;
    }

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC }],
    });
    const machineImage = ec2.MachineImage.latestAmazonLinux2023({
      cpuType: ec2.AmazonLinuxCpuType.ARM_64,
    });
    const instanceType = new ec2.InstanceType('t4g.nano');

    const plain = new ec2.Instance(this, 'Plain', { vpc, instanceType, machineImage });
    const declared = new ec2.Instance(this, 'Declared', {
      vpc,
      instanceType,
      machineImage,
      blockDevices: [
        {
          deviceName: '/dev/xvda',
          volume: ec2.BlockDeviceVolume.ebs(8, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            deleteOnTermination: true,
          }),
        },
        { deviceName: '/dev/sdb', volume: ec2.BlockDeviceVolume.ephemeral(0), mappingEnabled: false },
      ],
    });

    const suppressed = new ec2.Instance(this, 'Suppressed', {
      vpc,
      instanceType,
      machineImage,
      blockDevices: [
        { deviceName: '/dev/sdb', volume: ec2.BlockDeviceVolume.ephemeral(0), mappingEnabled: false },
      ],
    });
    new cdk.CfnOutput(this, 'SuppressedInstanceId', { value: suppressed.instanceId });

    // Declare only the size: the test needs every other EBS member left to AWS.
    const sizeOnly = new ec2.Instance(this, 'SizeOnly', {
      vpc,
      instanceType,
      machineImage,
      blockDevices: [
        { deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(8) },
        { deviceName: '/dev/sdc', volume: ec2.BlockDeviceVolume.ebs(1) },
      ],
    });
    new cdk.CfnOutput(this, 'SizeOnlyInstanceId', { value: sizeOnly.instanceId });

    // /dev/sdb stays listed before the root on purpose; it launches `true` so a failed launch
    // leaves no orphan volume.
    const reordered = new ec2.Instance(this, 'Reordered', {
      vpc,
      instanceType,
      machineImage,
      blockDevices: [
        {
          deviceName: '/dev/sdb',
          volume: ec2.BlockDeviceVolume.ebs(1, {
            volumeType: ec2.EbsDeviceVolumeType.GP2,
            deleteOnTermination: process.env.CDKD_TEST_REORDERED_SDB_DOT !== 'false',
          }),
        },
        {
          deviceName: '/dev/xvda',
          volume: ec2.BlockDeviceVolume.ebs(8, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            deleteOnTermination: true,
          }),
        },
      ],
    });
    new cdk.CfnOutput(this, 'ReorderedInstanceId', { value: reordered.instanceId });

    for (const [name, instance] of [
      ['Plain', plain],
      ['Declared', declared],
    ] as const) {
      const volume = new ec2.CfnVolume(this, `${name}Volume`, {
        availabilityZone: instance.instanceAvailabilityZone,
        size: 1,
        volumeType: 'gp3',
      });
      new ec2.CfnVolumeAttachment(this, `${name}Attachment`, {
        instanceId: instance.instanceId,
        volumeId: volume.ref,
        device: '/dev/sdf',
      });
      new cdk.CfnOutput(this, `${name}InstanceId`, { value: instance.instanceId });
      new cdk.CfnOutput(this, `${name}VolumeId`, { value: volume.ref });
    }
  }
}
