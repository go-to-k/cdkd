import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as neptune from 'aws-cdk-lib/aws-neptune';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as docdb from 'aws-cdk-lib/aws-docdb';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';

/**
 * Snapshot-capable resources whose Cloud Control delete handler may take a
 * final snapshot of its own (issue #4029; verify.sh records what each did),
 * each routed through Cloud Control and each declaring `DeletionPolicy: Delete`:
 *
 *   - An Aurora PostgreSQL `AWS::RDS::DBCluster` that is a member of an
 *     `AWS::RDS::GlobalCluster` (created on the SDK route since
 *     go-to-k/cdkd#5639 wired `GlobalClusterIdentifier`; verify.sh seeds its
 *     record to Cloud Control after phase 1). cdkd must detach it from the
 *     global cluster and delete it without a snapshot.
 *   - An `AWS::Neptune::DBCluster` (moved onto Cloud Control by verify.sh's
 *     `--recreate-via-cc-api` phase).
 *   - A Redis `AWS::ElastiCache::CacheCluster` (moved onto Cloud Control by
 *     verify.sh's `--recreate-via-cc-api` phase).
 *   - go-to-k/cdkd#7915: `SnapCache`, a second Redis cache cluster moved onto
 *     Cloud Control the same way, declaring `DeletionPolicy: Snapshot` (its
 *     `UpdateReplacePolicy` stays `Delete`, so the move takes no snapshot).
 *     Destroy refused it until cdkd handed it to ElastiCache, which takes
 *     cdkd's final snapshot.
 *
 *   - go-to-k/cdkd#8543: two DocumentDB clusters moved onto Cloud Control the
 *     same way, each with deletion protection on after the move. `SnapDocDB`
 *     declares `DeletionPolicy: Snapshot` (UpdateReplacePolicy stays Delete):
 *     destroy hands it to DocumentDB, which takes cdkd's final snapshot.
 *     `ProtDocDB` declares `DeletionPolicy: Delete`: destroy with
 *     `--remove-protection` hands it to the SDK provider, which lifts the
 *     protection `DeleteResource` cannot, and takes no snapshot.
 *
 * No DB instances: a cluster needs none to exist, delete or be snapshotted,
 * and each would add ten minutes to every run.
 *
 * covers: AWS::RDS::GlobalCluster
 * covers: AWS::RDS::DBCluster
 * covers: AWS::Neptune::DBCluster
 * covers: AWS::ElastiCache::CacheCluster
 * covers: AWS::DocDB::DBCluster
 * covers: AWS::DocDB::DBSubnetGroup
 */
export class CcFinalSnapshotHandlersStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { cidrMask: 24, name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });
    const subnetIds = vpc.isolatedSubnets.map((s) => s.subnetId);
    const securityGroup = new ec2.SecurityGroup(this, 'Sg', {
      vpc,
      description: 'cdkd cc-final-snapshot-handlers',
      allowAllOutbound: true,
    });

    // --- Aurora global-cluster member ------------------------------------
    const global = new rds.CfnGlobalCluster(this, 'Global', {
      globalClusterIdentifier: 'cdkd-ccfs-global',
      engine: 'aurora-postgresql',
      engineVersion: '16.13',
      deletionProtection: false,
    });
    global.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const auroraSubnets = new rds.CfnDBSubnetGroup(this, 'AuroraSubnets', {
      dbSubnetGroupDescription: 'cdkd cc-final-snapshot-handlers Aurora',
      subnetIds,
    });
    auroraSubnets.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // A generated password read through a dynamic reference: no credential
    // literal in the repository.
    const masterSecret = new secretsmanager.Secret(this, 'AuroraMaster', {
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: 'postgres' }),
        generateStringKey: 'password',
        excludePunctuation: true,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const member = new rds.CfnDBCluster(this, 'AuroraMember', {
      dbClusterIdentifier: 'cdkd-ccfs-aurora',
      engine: 'aurora-postgresql',
      engineVersion: '16.13',
      globalClusterIdentifier: global.ref,
      masterUsername: 'postgres',
      masterUserPassword: masterSecret.secretValueFromJson('password').unsafeUnwrap(),
      dbSubnetGroupName: auroraSubnets.ref,
      vpcSecurityGroupIds: [securityGroup.securityGroupId],
      serverlessV2ScalingConfiguration: { minCapacity: 0.5, maxCapacity: 1 },
      deletionProtection: false,
    });
    member.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // go-to-k/cdkd#8719: a second member, of its own global cluster, created
    // on the SDK route and seeded to cc-api after phase 1 like AuroraMember.
    // Phase 2 (CDKD_TEST_UPDATE=true) DROPS its GlobalClusterIdentifier: the
    // Cloud Control update detaches it, and must not re-send the
    // EnableGlobalWriteForwarding its read model holds (never declared here),
    // which RDS refuses once the cluster is detached. verify.sh then seeds the
    // record's GlobalClusterIdentifier back (what that failed update left), and
    // the destroy must not try to detach a cluster the global cluster no
    // longer lists.
    const detachGlobal = new rds.CfnGlobalCluster(this, 'DetachGlobal', {
      globalClusterIdentifier: 'cdkd-ccfs-detach-global',
      engine: 'aurora-postgresql',
      engineVersion: '16.13',
      deletionProtection: false,
    });
    detachGlobal.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const detachMember = new rds.CfnDBCluster(this, 'DetachMember', {
      dbClusterIdentifier: 'cdkd-ccfs-detach',
      engine: 'aurora-postgresql',
      engineVersion: '16.13',
      ...(process.env.CDKD_TEST_UPDATE === 'true'
        ? {}
        : { globalClusterIdentifier: detachGlobal.ref }),
      masterUsername: 'postgres',
      masterUserPassword: masterSecret.secretValueFromJson('password').unsafeUnwrap(),
      dbSubnetGroupName: auroraSubnets.ref,
      vpcSecurityGroupIds: [securityGroup.securityGroupId],
      serverlessV2ScalingConfiguration: { minCapacity: 0.5, maxCapacity: 1 },
      deletionProtection: false,
    });
    detachMember.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    // Once phase 2 drops the Ref, the global cluster is still deleted after it.
    detachMember.node.addDependency(detachGlobal);

    // --- Neptune ---------------------------------------------------------
    const neptuneSubnets = new neptune.CfnDBSubnetGroup(this, 'NeptuneSubnets', {
      dbSubnetGroupDescription: 'cdkd cc-final-snapshot-handlers Neptune',
      subnetIds,
    });
    neptuneSubnets.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const neptuneCluster = new neptune.CfnDBCluster(this, 'NeptuneCluster', {
      dbClusterIdentifier: 'cdkd-ccfs-neptune',
      dbSubnetGroupName: neptuneSubnets.ref,
      vpcSecurityGroupIds: [securityGroup.securityGroupId],
      deletionProtection: false,
      // As the cache below: `--recreate-via-cc-api` needs a change to act on.
      ...(process.env.CDKD_TEST_UPDATE === 'true'
        ? { tags: [{ key: 'cdkd-phase', value: 'cloud-control' }] }
        : {}),
    });
    neptuneCluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // --- ElastiCache -----------------------------------------------------
    const cacheSubnets = new elasticache.CfnSubnetGroup(this, 'CacheSubnets', {
      description: 'cdkd cc-final-snapshot-handlers ElastiCache',
      subnetIds,
    });
    cacheSubnets.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // go-to-k/cdkd#8740: a create can leave the cache's notification off (AWS
    // drops it); CloudFormation's next update turns it on, and so must the
    // Cloud Control one (CDKD_TEST_CACHE_NOTIFY=true, a tag change after the
    // move onto Cloud Control). The engine version, parameter group, windows
    // and tags mirror the measured create that dropped it; SnapshotRetentionLimit
    // is left out on purpose, as an automatic snapshot would trip this fixture's
    // no-snapshot check (#4029).
    const cacheTopic = new sns.CfnTopic(this, 'CacheTopic', { topicName: 'cdkd-ccfs-cache-topic' });
    const cache = new elasticache.CfnCacheCluster(this, 'Cache', {
      clusterName: 'cdkd-ccfs-cache',
      engine: 'redis',
      cacheNodeType: 'cache.t3.micro',
      numCacheNodes: 1,
      cacheSubnetGroupName: cacheSubnets.ref,
      vpcSecurityGroupIds: [securityGroup.securityGroupId],
      notificationTopicArn: cacheTopic.ref,
      engineVersion: '7.0',
      cacheParameterGroupName: 'default.redis7',
      preferredMaintenanceWindow: 'sun:05:00-sun:06:00',
      snapshotWindow: '03:00-04:00',
      autoMinorVersionUpgrade: false,
      // `--recreate-via-cc-api` acts only on a resource whose properties
      // change, so the phase that moves the cache onto Cloud Control adds a
      // tag (CDKD_TEST_UPDATE=true).
      ...(process.env.CDKD_TEST_UPDATE === 'true'
        ? {
            tags: [
              {
                key: 'cdkd-phase',
                value: process.env.CDKD_TEST_CACHE_NOTIFY === 'true' ? 'notify' : 'cloud-control',
              },
            ],
          }
        : {}),
    });
    cache.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // go-to-k/cdkd#7915: DeletionPolicy Snapshot ONLY. `applyRemovalPolicy`
    // would set UpdateReplacePolicy Snapshot too, and the move onto Cloud
    // Control (a replacement) would then take a snapshot of its own.
    const snapCache = new elasticache.CfnCacheCluster(this, 'SnapCache', {
      clusterName: 'cdkd-ccfs-snapcache',
      engine: 'redis',
      cacheNodeType: 'cache.t3.micro',
      numCacheNodes: 1,
      cacheSubnetGroupName: cacheSubnets.ref,
      vpcSecurityGroupIds: [securityGroup.securityGroupId],
      ...(process.env.CDKD_TEST_UPDATE === 'true'
        ? { tags: [{ key: 'cdkd-phase', value: 'cloud-control' }] }
        : {}),
    });
    snapCache.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.SNAPSHOT;

    // --- DocumentDB (go-to-k/cdkd#8543) ------------------------------------
    const docdbSubnets = new docdb.CfnDBSubnetGroup(this, 'DocDBSubnets', {
      dbSubnetGroupName: 'cdkd-ccfs-docdb',
      dbSubnetGroupDescription: 'cdkd cc-final-snapshot-handlers DocumentDB',
      subnetIds,
    });
    docdbSubnets.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Protection goes on only with the move onto Cloud Control
    // (CDKD_TEST_UPDATE=true): the move deletes the SDK-created copy first,
    // which protection would block. The master password is managed by
    // DocumentDB (no credential literal), and its secret goes with the cluster.
    const docdbProps = (id: string): docdb.CfnDBClusterProps => ({
      dbClusterIdentifier: id,
      masterUsername: 'cdkdadmin',
      manageMasterUserPassword: true,
      dbSubnetGroupName: docdbSubnets.ref,
      vpcSecurityGroupIds: [securityGroup.securityGroupId],
      deletionProtection: process.env.CDKD_TEST_UPDATE === 'true',
      ...(process.env.CDKD_TEST_UPDATE === 'true'
        ? { tags: [{ key: 'cdkd-phase', value: 'cloud-control' }] }
        : {}),
    });

    // DeletionPolicy Snapshot ONLY, as SnapCache: the move must take no snapshot.
    const snapDocDB = new docdb.CfnDBCluster(this, 'SnapDocDB', docdbProps('cdkd-ccfs-snapdocdb'));
    snapDocDB.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.SNAPSHOT;

    const protDocDB = new docdb.CfnDBCluster(this, 'ProtDocDB', docdbProps('cdkd-ccfs-protdocdb'));
    protDocDB.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
