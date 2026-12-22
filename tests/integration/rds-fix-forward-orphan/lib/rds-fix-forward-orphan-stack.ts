import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';

/**
 * Use only SDK-wired properties: these resources must stay on the SDK route, where
 * `isSameResource` lives.
 */
export class RdsFixForwardOrphanStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'rds-fix-forward-orphan');

    const vpc = new ec2.Vpc(this, 'Vpc', {
      // Keep 3 AZs and db.t3.micro: db.t4g.micro gp2 creates can fail for lack of AZ capacity.
      maxAzs: 3,
      natGateways: 0,
      subnetConfiguration: [
        { cidrMask: 24, name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });

    const subnetGroup = new rds.SubnetGroup(this, 'SubnetGroup', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      description: 'Subnet group for the rds-fix-forward-orphan fixture',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    if (process.env.WITH_ORPHANS !== 'true') return;

    const suffix = process.env.ORPHAN_FIX_FORWARD === 'true' ? '-b' : '';
    const prefix = this.stackName.toLowerCase();

    const cluster = new rds.CfnDBCluster(this, 'OrphanCluster', {
      dbClusterIdentifier: `${prefix}-orphan-cluster${suffix}`,
      engine: 'aurora-postgresql',
      masterUsername: 'cdkdadmin',
      masterUserPassword: 'CdkdIntegNotASecret4606',
      dbSubnetGroupName: subnetGroup.subnetGroupName,
      deletionProtection: false,
    });
    cluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const instance = new rds.CfnDBInstance(this, 'OrphanInstance', {
      dbInstanceIdentifier: `${prefix}-orphan-db${suffix}`,
      engine: 'postgres',
      dbInstanceClass: 'db.t3.micro',
      allocatedStorage: '20',
      masterUsername: 'cdkdadmin',
      masterUserPassword: 'CdkdIntegNotASecret4606',
      dbSubnetGroupName: subnetGroup.subnetGroupName,
      publiclyAccessible: false,
      deletionProtection: false,
    });
    instance.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // The two spellings are deliberate: RDS stores identifiers lower-cased and matches them in any
    // case.
    const fixForward = process.env.ORPHAN_FIX_FORWARD === 'true';
    const held = new rds.CfnDBCluster(this, fixForward ? 'AdoptedCluster' : 'HeldCluster', {
      dbClusterIdentifier: fixForward ? `${this.stackName}-Held-Cluster` : `${prefix}-held-cluster`,
      engine: 'aurora-postgresql',
      masterUsername: 'cdkdadmin',
      masterUserPassword: 'CdkdIntegNotASecret4606',
      dbSubnetGroupName: subnetGroup.subnetGroupName,
      deletionProtection: false,
    });
    held.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
