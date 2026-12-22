import * as cdk from 'aws-cdk-lib';
import * as redshift from 'aws-cdk-lib/aws-redshift';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import { Construct } from 'constructs';

export class DeletionPolicySnapshotHeavyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const password = process.env.CDKD_TEST_RS_PASSWORD;
    if (!password) {
      throw new Error('CDKD_TEST_RS_PASSWORD env var is required (set by verify.sh)');
    }

    const cluster = new redshift.CfnCluster(this, 'Warehouse', {
      // Explicit id: Cloud Control's auto-generated name can be an invalid Redshift identifier.
      clusterIdentifier: 'cdkd-integ-dps-heavy-rs',
      clusterType: 'single-node',
      // dc2.large is retired for new clusters; check `describe-orderable-cluster-options` before
      // changing the type.
      nodeType: 'ra3.large',
      dbName: 'cdkdinteg',
      masterUsername: 'cdkdadmin',
      masterUserPassword: password,
      publiclyAccessible: false,
      // CFn defaults this to false, making the delete take its own snapshot besides cdkd's.
      skipFinalClusterSnapshot: true,
      tags: [{ key: 'cdkd-integ', value: 'deletion-policy-snapshot-heavy-redshift' }],
    });
    cluster.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.SNAPSHOT;
    new cdk.CfnOutput(this, 'ClusterId', { value: cluster.ref });

    const group = new elasticache.CfnReplicationGroup(this, 'Cache', {
      replicationGroupId: 'cdkd-integ-dps-heavy-rg',
      replicationGroupDescription: 'cdkd deletion-policy-snapshot-heavy integ (issue #1353)',
      engine: 'redis',
      cacheNodeType: 'cache.t3.micro',
      numCacheClusters: 1,
      automaticFailoverEnabled: false,
      tags: [{ key: 'cdkd-integ', value: 'deletion-policy-snapshot-heavy-redis' }],
    });
    group.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.SNAPSHOT;
    new cdk.CfnOutput(this, 'ReplicationGroupId', { value: group.ref });
  }
}
