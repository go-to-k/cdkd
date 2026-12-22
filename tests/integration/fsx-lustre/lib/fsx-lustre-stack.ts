import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as fsx from 'aws-cdk-lib/aws-fsx';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';

/**
 * covers: AWS::FSx::FileSystem
 * covers: AWS::EC2::VPC
 * covers: AWS::EC2::SecurityGroup
 * covers: AWS::Logs::LogGroup
 */
export class FsxLustreStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';
    const isMaintAlt = process.env.CDKD_TEST_MAINT_ALT === 'true';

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

    const fileSystem = new fsx.LustreFileSystem(this, 'Fs', {
      vpc,
      vpcSubnet: vpc.publicSubnets[0],
      storageCapacityGiB: 1200,
      lustreConfiguration: {
        deploymentType: fsx.LustreDeploymentType.SCRATCH_2,
        ...(isRemoval
          ? {
              // On the wire "7:03:30" or "1:04:45"; verify.sh picks the second when AWS already
              // holds the first.
              weeklyMaintenanceStartTime: new fsx.LustreMaintenanceTime(
                isMaintAlt
                  ? { day: fsx.Weekday.MONDAY, hour: 4, minute: 45 }
                  : { day: fsx.Weekday.SUNDAY, hour: 3, minute: 30 }
              ),
            }
          : {
              dataCompressionType: isUpdate
                ? fsx.LustreDataCompressionType.LZ4
                : fsx.LustreDataCompressionType.NONE,
            }),
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // FSx requires the /aws/fsx prefix. The ARN omits `:*` so verify.sh can compare it with FSx's
    // Destination.
    const logGroup = new logs.LogGroup(this, 'LustreLogs', {
      logGroupName: `/aws/fsx/${this.stackName}`,
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const logGroupArn = this.formatArn({
      service: 'logs',
      resource: 'log-group',
      resourceName: logGroup.logGroupName,
      arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
    });
    (fileSystem.node.defaultChild as fsx.CfnFileSystem).addPropertyOverride(
      'LustreConfiguration.LogConfiguration',
      { Level: isUpdate ? 'ERROR_ONLY' : 'WARN_ERROR', Destination: logGroupArn }
    );

    // verify.sh cleanup finds leftover file systems by this constant tag.
    cdk.Tags.of(fileSystem).add('cdkd-integ', 'fsx-lustre');
    cdk.Tags.of(fileSystem).add('env', isUpdate ? 'changed' : 'test');
    if (!isUpdate) {
      cdk.Tags.of(fileSystem).add('dropme', 'yes');
    }

    const persistentFs = new fsx.CfnFileSystem(this, 'PersistentFs', {
      fileSystemType: 'LUSTRE',
      fileSystemTypeVersion: '2.15',
      storageType: 'SSD',
      storageCapacity: 1200,
      subnetIds: [vpc.publicSubnets[0]!.subnetId],
      securityGroupIds: [fileSystem.connections.securityGroups[0]!.securityGroupId],
      lustreConfiguration: {
        deploymentType: 'PERSISTENT_2',
        ...(!isRemoval && {
          dailyAutomaticBackupStartTime: '05:00',
          automaticBackupRetentionDays: 3,
          perUnitStorageThroughput: 125,
          metadataConfiguration: { mode: 'USER_PROVISIONED', iops: 3000 },
        }),
      },
    });
    cdk.Tags.of(persistentFs).add('cdkd-integ', 'fsx-lustre');

    // FS_FIX_FORWARD changes the security group, so the create token changes and FSx makes a NEW
    // file system.
    if (process.env.INJECT_FS_ORPHAN === 'true') {
      // Keep through the fix-forward: the earlier file system's ENIs sit in this group until it is
      // deleted.
      const orphanSg = new ec2.SecurityGroup(this, 'OrphanFsSg', { vpc });
      orphanSg.connections.allowInternally(ec2.Port.tcp(988));
      orphanSg.connections.allowInternally(ec2.Port.tcpRange(1018, 1023));
      const fsSg = fileSystem.connections.securityGroups[0]!;
      const orphanFs = new fsx.CfnFileSystem(this, 'OrphanFs', {
        fileSystemType: 'LUSTRE',
        storageCapacity: 1200,
        subnetIds: [vpc.publicSubnets[0]!.subnetId],
        securityGroupIds: [
          process.env.FS_FIX_FORWARD === 'true' ? fsSg.securityGroupId : orphanSg.securityGroupId,
        ],
        lustreConfiguration: { deploymentType: 'SCRATCH_2' },
      });
      cdk.Tags.of(orphanFs).add('cdkd-integ', 'fsx-lustre');
    }

    new cdk.CfnOutput(this, 'FileSystemId', { value: fileSystem.fileSystemId });
    new cdk.CfnOutput(this, 'LogDestinationArn', { value: logGroupArn });
    new cdk.CfnOutput(this, 'PersistentFileSystemId', { value: persistentFs.ref });
    new cdk.CfnOutput(this, 'DnsName', { value: fileSystem.dnsName });
    new cdk.CfnOutput(this, 'MountName', { value: fileSystem.mountName });
  }
}
