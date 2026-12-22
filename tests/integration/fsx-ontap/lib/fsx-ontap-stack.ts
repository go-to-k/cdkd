import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as fsx from 'aws-cdk-lib/aws-fsx';
import type { Construct } from 'constructs';

/**
 * covers: AWS::FSx::FileSystem
 * covers: AWS::EC2::VPC
 */
export class FsxOntapStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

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
      fileSystemType: 'ONTAP',
      storageCapacity: 1024,
      subnetIds: [vpc.publicSubnets[0].subnetId],
      ontapConfiguration: {
        deploymentType: 'SINGLE_AZ_1',
        throughputCapacity: 128,
        // 0 disables automatic backups (default 30), so nothing chargeable survives the destroy.
        automaticBackupRetentionDays: 0,
        // Not ThroughputCapacity: scaling ONTAP throughput adds tens of minutes and raises the
        // hourly bill.
        weeklyMaintenanceStartTime: isUpdate ? '2:06:00' : '1:05:00',
        diskIopsConfiguration: {
          mode: 'AUTOMATIC',
        },
      },
    });
    fileSystem.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    cdk.Tags.of(fileSystem).add('cdkd-integ', 'fsx-ontap');
    cdk.Tags.of(fileSystem).add('env', isUpdate ? 'changed' : 'test');
    if (!isUpdate) {
      cdk.Tags.of(fileSystem).add('dropme', 'yes');
    }

    new cdk.CfnOutput(this, 'FileSystemId', { value: fileSystem.ref });
    // ONTAP file systems have no top-level DNSName, so ResourceARN is the attribute to assert.
    new cdk.CfnOutput(this, 'ResourceArn', { value: fileSystem.attrResourceArn });
  }
}
