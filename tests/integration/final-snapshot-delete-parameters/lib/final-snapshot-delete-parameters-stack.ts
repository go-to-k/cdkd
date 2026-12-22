import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as memorydb from 'aws-cdk-lib/aws-memorydb';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as rss from 'aws-cdk-lib/aws-redshiftserverless';
import * as sm from 'aws-cdk-lib/aws-secretsmanager';

/**
 * covers: AWS::ElastiCache::ServerlessCache
 * covers: AWS::MemoryDB::Cluster
 * covers: AWS::MemoryDB::SubnetGroup
 * covers: AWS::RedshiftServerless::Namespace
 * covers: AWS::RedshiftServerless::Workgroup
 * covers: AWS::RDS::DBInstance
 * covers: AWS::SecretsManager::Secret
 */
export class FinalSnapshotDeleteParametersStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const removal = process.env.CDKD_TEST_REMOVAL === 'true';
    const prefix = 'cdkd-fsdp';

    if (!removal) {
      new elasticache.CfnServerlessCache(this, 'RemovedCache', {
        serverlessCacheName: `${prefix}-removed`,
        engine: 'valkey',
        finalSnapshotName: `${prefix}-removed-final`,
      });
    }
    new elasticache.CfnServerlessCache(this, 'Cache', {
      serverlessCacheName: `${prefix}-cache`,
      engine: 'valkey',
      finalSnapshotName: `${prefix}-cache-final`,
    });

    const vpc = ec2.Vpc.fromLookup(this, 'DefaultVpc', { isDefault: true });
    const subnets = new memorydb.CfnSubnetGroup(this, 'Subnets', {
      subnetGroupName: `${prefix}-subnets`,
      subnetIds: vpc.publicSubnets.slice(0, 2).map((s) => s.subnetId),
    });
    const cluster = new memorydb.CfnCluster(this, 'Cluster', {
      clusterName: `${prefix}-cluster`,
      nodeType: 'db.t4g.small',
      aclName: 'open-access',
      numShards: 1,
      numReplicasPerShard: 0,
      subnetGroupName: subnets.subnetGroupName,
      finalSnapshotName: `${prefix}-cluster-final`,
    });
    cluster.addDependency(subnets);

    const namespace = new rss.CfnNamespace(this, 'Namespace', {
      namespaceName: `${prefix}-namespace`,
      finalSnapshotName: `${prefix}-namespace-final`,
      finalSnapshotRetentionPeriod: 1,
    });
    // AWS refuses the final snapshot of a namespace with no workgroup, and destroy removes the
    // workgroup first because it depends on the namespace.
    const workgroup = new rss.CfnWorkgroup(this, 'Workgroup', {
      workgroupName: `${prefix}-workgroup`,
      namespaceName: namespace.namespaceName,
      baseCapacity: 8,
    });
    workgroup.addDependency(namespace);

    // RDS refuses a MySQL replica of a source with ManageMasterUserPassword, so use a generated
    // secret.
    const password = new sm.CfnSecret(this, 'SourcePassword', {
      generateSecretString: { passwordLength: 24, excludePunctuation: true },
    });
    const source = new rds.CfnDBInstance(this, 'Source', {
      dbInstanceIdentifier: `${prefix}-source`,
      engine: 'mysql',
      dbInstanceClass: 'db.t4g.micro',
      allocatedStorage: '20',
      masterUsername: 'admin',
      masterUserPassword: `{{resolve:secretsmanager:${password.ref}}}`,
      backupRetentionPeriod: 1,
      publiclyAccessible: false,
      // SDK-unwired, so routed through Cloud Control; keep DeletionPolicy unset so
      // CloudFormation's default Snapshot governs.
      deleteAutomatedBackups: false,
    });
    const replica = new rds.CfnDBInstance(this, 'Replica', {
      dbInstanceIdentifier: `${prefix}-replica`,
      sourceDbInstanceIdentifier: source.ref,
      dbInstanceClass: 'db.t4g.micro',
      backupRetentionPeriod: 1,
      deleteAutomatedBackups: false,
      // SDK-unwired: routes the replica through Cloud Control.
      applyImmediately: true,
    });
    replica.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.SNAPSHOT;
  }
}
