import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/**
 * covers: AWS::EFS::FileSystem
 *
 * An empty, encrypted replication pair can take more than 15 minutes
 * to synchronize. Manage the destination explicitly so destroy owns it.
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
    const source = new cdk.CfnResource(this, 'Source', {
      type: 'AWS::EFS::FileSystem',
      properties: {
        ...common,
        FileSystemTags: [{ Key: 'Name', Value: id + '-source' }],
        ...(process.env.CDKD_TEST_UPDATE !== 'true' && {
          ReplicationConfiguration: {
            Destinations: [{ FileSystemId: destination.ref, Region: this.region }],
          },
        }),
      },
    });
    source.addDependency(destination);
  }
}
