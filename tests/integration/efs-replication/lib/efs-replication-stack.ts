import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/**
 * An empty encrypted replication pair can take over 15 min to sync; declare the destination so
 * destroy owns it.
 * covers: AWS::EFS::FileSystem
 */
export class EfsReplicationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const common = { Encrypted: true, BackupPolicy: { Status: 'DISABLED' } };
    const destination = new cdk.CfnResource(this, 'Destination', {
      type: 'AWS::EFS::FileSystem',
      properties: {
        ...common,
        FileSystemProtection: { ReplicationOverwriteProtection: 'DISABLED' },
        FileSystemTags: [{ Key: 'Name', Value: id + '-dest' }],
      },
    });
    const seed = process.env.CDKD_TEST_SEED === 'true';
    const source = new cdk.CfnResource(this, 'Source', {
      type: 'AWS::EFS::FileSystem',
      properties: {
        ...common,
        PerformanceMode: seed ? 'maxIO' : 'generalPurpose',
        ThroughputMode: 'bursting',
        FileSystemTags: [{ Key: 'Name', Value: id + '-source' }],
        ...(!seed && process.env.CDKD_TEST_UPDATE !== 'true' && {
          ReplicationConfiguration: {
            Destinations: [{ FileSystemId: destination.ref, Region: this.region }],
          },
        }),
      },
    });
    source.addDependency(destination);

    const oz = process.env.CDKD_TEST_OZ;
    if (oz !== undefined) {
      new cdk.CfnResource(this, 'OzSource', {
        type: 'AWS::EFS::FileSystem',
        properties: {
          ...common,
          FileSystemTags: [
            { Key: 'Name', Value: id + '-oz' },
            { Key: 'cdkd-8485', Value: oz },
          ],
          ReplicationConfiguration: {
            Destinations: [{ Region: this.region, AvailabilityZoneName: cdk.Fn.sub('${AWS::Region}a') }],
          },
        },
      });
    }
  }
}
