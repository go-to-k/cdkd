import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as neptune from 'aws-cdk-lib/aws-neptune';

/**
 * OrphanInstance sits in BaseCluster: one in a cluster whose CREATE fails in the same deploy is
 * never attempted. All three must stay on the SDK route.
 */
export class NeptuneFixForwardOrphanStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'neptune-fix-forward-orphan');

    const vpc = new ec2.Vpc(this, 'Vpc', {
      // Three AZs: db.t3.medium is orderable in us-east-1a/b/c, and instance CREATEs can fail for
      // AZ capacity with only two.
      maxAzs: 3,
      natGateways: 0,
      subnetConfiguration: [
        { cidrMask: 24, name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });

    const subnetGroup = new neptune.CfnDBSubnetGroup(this, 'SubnetGroup', {
      dbSubnetGroupDescription: 'Subnet group for the neptune-fix-forward-orphan fixture',
      subnetIds: vpc.isolatedSubnets.map((s) => s.subnetId),
    });
    subnetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const prefix = this.stackName.toLowerCase();

    const baseCluster = new neptune.CfnDBCluster(this, 'BaseCluster', {
      dbClusterIdentifier: `${prefix}-base-cluster`,
      dbSubnetGroupName: subnetGroup.ref,
      deletionProtection: false,
    });
    baseCluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    if (process.env.WITH_ORPHANS !== 'true') return;

    const suffix = process.env.ORPHAN_FIX_FORWARD === 'true' ? '-b' : '';

    const cluster = new neptune.CfnDBCluster(this, 'OrphanCluster', {
      dbClusterIdentifier: `${prefix}-orphan-cluster${suffix}`,
      dbSubnetGroupName: subnetGroup.ref,
      deletionProtection: false,
    });
    cluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const instance = new neptune.CfnDBInstance(this, 'OrphanInstance', {
      dbInstanceIdentifier: `${prefix}-orphan-db${suffix}`,
      // db.t4g.medium is orderable in only two of the three AZs.
      dbInstanceClass: 'db.t3.medium',
      dbClusterIdentifier: baseCluster.ref,
    });
    instance.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
