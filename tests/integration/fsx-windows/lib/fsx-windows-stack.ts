import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as fsx from 'aws-cdk-lib/aws-fsx';
import type { Construct } from 'constructs';

/**
 * covers: AWS::FSx::FileSystem
 * covers: AWS::EC2::VPC
 */
export class FsxWindowsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isDeployTypeChange = process.env.CDKD_TEST_DEPLOYTYPE_CHANGE === 'true';
    const activeDirectoryId = process.env.FSX_AD_ID;

    // The Managed AD needs two subnets in different AZs.
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
        },
      ],
    });

    new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
    new cdk.CfnOutput(this, 'SubnetIdA', { value: vpc.publicSubnets[0].subnetId });
    new cdk.CfnOutput(this, 'SubnetIdB', { value: vpc.publicSubnets[1].subnetId });

    if (!activeDirectoryId) {
      return;
    }

    const fileSystem = new fsx.CfnFileSystem(this, 'Fs', {
      fileSystemType: 'WINDOWS',
      storageCapacity: 32,
      storageType: 'SSD',
      subnetIds: [vpc.publicSubnets[0].subnetId],
      windowsConfiguration: {
        activeDirectoryId,
        deploymentType: isDeployTypeChange ? 'SINGLE_AZ_2' : 'SINGLE_AZ_1',
        throughputCapacity: 8,
        automaticBackupRetentionDays: 0,
        weeklyMaintenanceStartTime: isUpdate ? '2:06:00' : '1:05:00',
        // FSx lowercases alias names, so re-casing the kept alias is deliberately no change.
        aliases: isUpdate
          ? ['keep.corp.cdkd-integ.com', 'add.corp.cdkd-integ.com']
          : ['Keep.corp.cdkd-integ.com', 'drop.corp.cdkd-integ.com'],
        diskIopsConfiguration: {
          mode: 'AUTOMATIC',
        },
      },
    });
    fileSystem.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    cdk.Tags.of(fileSystem).add('cdkd-integ', 'fsx-windows');
    cdk.Tags.of(fileSystem).add('env', isUpdate ? 'changed' : 'test');
    if (!isUpdate) {
      cdk.Tags.of(fileSystem).add('dropme', 'yes');
    }

    new cdk.CfnOutput(this, 'FileSystemId', { value: fileSystem.ref });
    new cdk.CfnOutput(this, 'DnsName', { value: fileSystem.attrDnsName });
    new cdk.CfnOutput(this, 'ResourceArn', { value: fileSystem.attrResourceArn });
  }
}
