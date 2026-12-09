import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as memorydb from 'aws-cdk-lib/aws-memorydb';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as rss from 'aws-cdk-lib/aws-redshiftserverless';
import * as sm from 'aws-cdk-lib/aws-secretsmanager';

/**
 * Integ probe for the write-only delete parameters Cloud Control
 * `DeleteResource` drops (go-to-k/cdkd#7515): CloudFormation hands the
 * delete handler the template's values, Cloud Control the identifier alone.
 *
 * covers: AWS::ElastiCache::ServerlessCache
 * covers: AWS::MemoryDB::Cluster
 * covers: AWS::MemoryDB::SubnetGroup
 * covers: AWS::RedshiftServerless::Namespace
 * covers: AWS::RedshiftServerless::Workgroup
 * covers: AWS::RDS::DBInstance
 * covers: AWS::SecretsManager::Secret
 *
 * - `RemovedCache` (ElastiCache serverless, `FinalSnapshotName`) is removed
 *   from the template in phase 2 (CDKD_TEST_REMOVAL=true): the deploy's
 *   removal delete takes the final snapshot.
 * - `Cache`, `Cluster` (MemoryDB) and `Namespace` (Redshift Serverless, with
 *   `FinalSnapshotRetentionPeriod`) are destroyed: each leaves its final
 *   snapshot.
 * - `Replica` is a MySQL read replica under `DeletionPolicy: Snapshot`
 *   declaring `DeleteAutomatedBackups: false`, routed through Cloud Control
 *   by its SDK-unwired `ApplyImmediately`: CloudFormation deletes a replica
 *   without a final snapshot (#6047), and its automated backups are kept.
 * - `Source`, the replica's source, is a standalone instance with NO
 *   `DeletionPolicy` (CloudFormation's default `Snapshot`, #4030) declaring
 *   `DeleteAutomatedBackups: false`, which routes it through Cloud Control
 *   (go-to-k/cdkd#7906). Destroy hands it to RDS with cdkd's final snapshot
 *   (`cdkd-fsdp-source-final-<timestamp>`) instead of refusing it, and its
 *   automated backups are kept.
 *
 * Every resource is Cloud Control-routed (no SDK provider handles these
 * types; the replica by the unwired property); verify.sh asserts that
 * premise from the state records.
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
    // A namespace with no workgroup cannot be snapshotted: AWS refuses the
    // final snapshot. Destroy removes the workgroup first (it depends on the
    // namespace), as CloudFormation does.
    const workgroup = new rss.CfnWorkgroup(this, 'Workgroup', {
      workgroupName: `${prefix}-workgroup`,
      namespaceName: namespace.namespaceName,
      baseCapacity: 8,
    });
    workgroup.addDependency(namespace);

    // RDS refuses a MySQL replica of a source with ManageMasterUserPassword,
    // so the password is a generated secret, read by dynamic reference.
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
      // go-to-k/cdkd#7906: SDK-unwired, so the instance is routed through
      // Cloud Control; no DeletionPolicy, so CloudFormation's default
      // Snapshot governs its delete.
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
