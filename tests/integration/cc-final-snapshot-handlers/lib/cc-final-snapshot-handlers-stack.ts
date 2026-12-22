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
    // Keeps the global cluster deleted after the member once phase 2 drops the Ref.
    detachMember.node.addDependency(detachGlobal);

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
      ...(process.env.CDKD_TEST_UPDATE === 'true'
        ? { tags: [{ key: 'cdkd-phase', value: 'cloud-control' }] }
        : {}),
    });
    neptuneCluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const cacheSubnets = new elasticache.CfnSubnetGroup(this, 'CacheSubnets', {
      description: 'cdkd cc-final-snapshot-handlers ElastiCache',
      subnetIds,
    });
    cacheSubnets.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // No SnapshotRetentionLimit on purpose: an automatic snapshot would trip the no-snapshot
    // check.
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
      // `--recreate-via-cc-api` acts only on a resource whose properties change, hence the added
      // tag.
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

    // Not `applyRemovalPolicy`: it also sets UpdateReplacePolicy Snapshot, so the move to Cloud
    // Control would snapshot.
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

    const docdbSubnets = new docdb.CfnDBSubnetGroup(this, 'DocDBSubnets', {
      dbSubnetGroupName: 'cdkd-ccfs-docdb',
      dbSubnetGroupDescription: 'cdkd cc-final-snapshot-handlers DocumentDB',
      subnetIds,
    });
    docdbSubnets.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Protect only on the Cloud Control move: the move deletes the SDK-created copy, which
    // protection would block.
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

    const snapDocDB = new docdb.CfnDBCluster(this, 'SnapDocDB', docdbProps('cdkd-ccfs-snapdocdb'));
    snapDocDB.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.SNAPSHOT;

    const protDocDB = new docdb.CfnDBCluster(this, 'ProtDocDB', docdbProps('cdkd-ccfs-protdocdb'));
    protDocDB.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
