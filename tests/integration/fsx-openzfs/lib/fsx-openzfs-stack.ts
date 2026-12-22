import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as fsx from 'aws-cdk-lib/aws-fsx';
import type { Construct } from 'constructs';

/**
 * covers: AWS::FSx::FileSystem
 * covers: AWS::EC2::VPC
 */
export class FsxOpenZfsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';
    const isMaintAlt = process.env.CDKD_TEST_MAINT_ALT === 'true';
    const isTpRemoval = process.env.CDKD_TEST_TP_REMOVAL === 'true';
    const isRecordSize = process.env.CDKD_TEST_RECORDSIZE_CHANGE === 'true';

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

    const fileSystem = new fsx.CfnFileSystem(this, 'Fs', {
      fileSystemType: 'OPENZFS',
      ...(isRemoval ? {} : { storageCapacity: 64, storageType: 'SSD', networkType: 'IPV4' }),
      subnetIds: [vpc.publicSubnets[0].subnetId],
      openZfsConfiguration: {
        deploymentType: 'SINGLE_AZ_1',
        ...(!isTpRemoval && { throughputCapacity: isUpdate ? 128 : 64 }),
        ...(isUpdate && { options: ['DELETE_CHILD_VOLUMES_AND_SNAPSHOTS'] }),
        // Times must match MAINT_TARGET / MAINT_ALT_TARGET in verify.sh.
        ...(isRemoval && { weeklyMaintenanceStartTime: isMaintAlt ? '1:04:45' : '7:03:30' }),
        rootVolumeConfiguration: {
          recordSizeKiB: isRecordSize ? 64 : 128,
          dataCompressionType: 'LZ4',
          // Two clients and two quotas on purpose: AWS returns them reordered and adds zero quotas
          // for user and group 0.
          nfsExports: [
            {
              clientConfigurations: [
                { clients: '10.0.0.0/8', options: ['sync', 'rw', 'crossmnt'] },
                { clients: '*', options: ['ro'] },
              ],
            },
          ],
          userAndGroupQuotas: [
            { type: 'USER', id: 1001, storageCapacityQuotaGiB: 3 },
            { type: 'GROUP', id: 1001, storageCapacityQuotaGiB: 7 },
          ],
        },
      },
    });
    fileSystem.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    cdk.Tags.of(fileSystem).add('cdkd-integ', 'fsx-openzfs');
    cdk.Tags.of(fileSystem).add('env', isUpdate ? 'changed' : 'test');
    if (!isUpdate) {
      cdk.Tags.of(fileSystem).add('dropme', 'yes');
    }

    if (isUpdate) {
      const volume = new fsx.CfnVolume(this, 'Vol', {
        volumeType: 'OPENZFS',
        name: 'cdkd_vol',
        openZfsConfiguration: {
          parentVolumeId: fileSystem.attrRootVolumeId,
          options: ['DELETE_CHILD_VOLUMES_AND_SNAPSHOTS'],
        },
      });
      volume.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      new cdk.CfnOutput(this, 'VolumeId', { value: volume.attrVolumeId });
    }

    new cdk.CfnOutput(this, 'FileSystemId', { value: fileSystem.ref });
    new cdk.CfnOutput(this, 'DnsName', { value: fileSystem.attrDnsName });
    new cdk.CfnOutput(this, 'RootVolumeId', { value: fileSystem.attrRootVolumeId });
  }
}
