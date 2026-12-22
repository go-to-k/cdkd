import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as docdb from 'aws-cdk-lib/aws-docdb';

/**
 * Use only SDK-provider-handled properties: `isSameResource` lives on the SDK route, not Cloud
 * Control.
 */
export class DocdbFixForwardOrphanStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'docdb-fix-forward-orphan');

    const vpc = new ec2.Vpc(this, 'Vpc', {
      // Three AZs: with two, an AZ short of instance capacity can fail the instance CREATE.
      maxAzs: 3,
      natGateways: 0,
      subnetConfiguration: [
        { cidrMask: 24, name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });

    const subnetGroup = new docdb.CfnDBSubnetGroup(this, 'SubnetGroup', {
      dbSubnetGroupDescription: 'Subnet group for the docdb-fix-forward-orphan fixture',
      subnetIds: vpc.isolatedSubnets.map((s) => s.subnetId),
    });
    subnetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const prefix = this.stackName.toLowerCase();

    const baseCluster = new docdb.CfnDBCluster(this, 'BaseCluster', {
      dbClusterIdentifier: `${prefix}-base-cluster`,
      masterUsername: 'cdkdadmin',
      masterUserPassword: 'CdkdIntegNotASecret4606',
      dbSubnetGroupName: subnetGroup.ref,
      // Explicit, so no default key brings KMS into the denied role's CREATE.
      storageEncrypted: false,
      deletionProtection: false,
    });
    baseCluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    if (process.env.WITH_ORPHANS !== 'true') return;

    const suffix = process.env.ORPHAN_FIX_FORWARD === 'true' ? '-b' : '';

    const cluster = new docdb.CfnDBCluster(this, 'OrphanCluster', {
      dbClusterIdentifier: `${prefix}-orphan-cluster${suffix}`,
      masterUsername: 'cdkdadmin',
      masterUserPassword: 'CdkdIntegNotASecret4606',
      dbSubnetGroupName: subnetGroup.ref,
      // Explicit, so no default key brings KMS into the denied role's CREATE.
      storageEncrypted: false,
      deletionProtection: false,
    });
    cluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const instance = new docdb.CfnDBInstance(this, 'OrphanInstance', {
      dbInstanceIdentifier: `${prefix}-orphan-db${suffix}`,
      dbClusterIdentifier: baseCluster.ref,
      // db.t3.medium is not orderable in us-east-1e.
      dbInstanceClass: 'db.t3.medium',
    });
    instance.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
