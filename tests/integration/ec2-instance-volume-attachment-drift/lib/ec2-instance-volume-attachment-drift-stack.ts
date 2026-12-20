import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#6384: an `AWS::EC2::VolumeAttachment` attaches its volume after
 * the instance settles, and `DescribeInstances` lists it under the instance's
 * `BlockDeviceMappings`. Before the fix `cdkd drift` reported that device as
 * drift on every run of an untouched stack, and `--revert` printed success
 * while changing nothing.
 *
 * Two instances, each with an attached volume:
 *  - `Plain` declares no `BlockDeviceMappings` (the CDK default), so drift
 *    does not compare the list at all;
 *  - `Declared` declares its root device (`blockDevices`), so drift compares
 *    the declared device only, and an out-of-band change to it is still drift.
 *    It also suppresses `/dev/sdb` (`NoDevice`), which no read lists, so its
 *    template baseline never reports that device (go-to-k/cdkd#8438);
 *  - `Suppressed` declares only that suppression, so its template baseline
 *    compares its mappings clean (go-to-k/cdkd#8438);
 *  - `SizeOnly` and `Reordered` (no attachment) are template-baseline
 *    arms for go-to-k/cdkd#8444 and go-to-k/cdkd#8452.
 */
export class Ec2InstanceVolumeAttachmentDriftStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // #8310 uses an unattached Multi-AZ volume and a Cloud Control instance.
    // Keep these out of the SDK attachment drift check in phases 1–6.
    const phase = process.env.CDKD_TEST_EC2_OMIT;
    if (phase) {
      const vpc = new ec2.CfnVPC(this, 'Network', { cidrBlock: '10.0.0.0/24' });
      const subnet = new ec2.CfnSubnet(this, 'Subnet', {
        availabilityZone: process.env.CDKD_TEST_PRIMARY_AZ,
        vpcId: vpc.ref,
        cidrBlock: '10.0.0.0/24',
      });
      // Phase 7c: `Extra` is attached through Tagged's `Volumes`, then the
      // list is removed (go-to-k/cdkd#8705: the root stays attached);
      // CDKD_TEST_TAGGED_TYPE then asks for an instance type the x86 image
      // cannot run (go-to-k/cdkd#8707: the refused update starts Tagged again).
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
      // go-to-k/cdkd#8477: a Cloud Control instance declaring its root (true)
      // and /dev/sdb (false). verify.sh arms the seed copy's /dev/sdb before
      // the recreate. Phase 7b (#8482, #8484) adds a tag, then sets /dev/sdb
      // true in a DeleteOnTermination-only deploy.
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
      // The pinned L1 does not yet expose this property.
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
        // go-to-k/cdkd#8438: a suppressed device, which DescribeInstances
        // never lists.
        { deviceName: '/dev/sdb', volume: ec2.BlockDeviceVolume.ephemeral(0), mappingEnabled: false },
      ],
    });

    // go-to-k/cdkd#8438: a template whose only mapping is a suppressed device:
    // no declared device can be read, and none of the live ones is its own.
    const suppressed = new ec2.Instance(this, 'Suppressed', {
      vpc,
      instanceType,
      machineImage,
      blockDevices: [
        { deviceName: '/dev/sdb', volume: ec2.BlockDeviceVolume.ephemeral(0), mappingEnabled: false },
      ],
    });
    new cdk.CfnOutput(this, 'SuppressedInstanceId', { value: suppressed.instanceId });

    // go-to-k/cdkd#8444: `ebs(size)` alone leaves the volume type, IOPS,
    // throughput, encryption, snapshot and DeleteOnTermination to AWS: the
    // root takes the AMI's, the new /dev/sdc the RunInstances defaults.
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

    // go-to-k/cdkd#8452: the data device listed BEFORE the root, each
    // declaring DeleteOnTermination beside a size and type only. A revert
    // pairs the read by device and compares it as drift does (the members
    // the template leaves out, at the launch's values, drop): it clears
    // /dev/sdb's declared false, and sets the root's true back only on the
    // volume the drift read found, on the recorded image (#8463). It
    // launches /dev/sdb `true` and a later deploy declares `false`
    // (CDKD_TEST_REORDERED_SDB_DOT), so no failed launch leaves a volume
    // that outlives its instance.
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
