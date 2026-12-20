import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

/**
 * Failure-seeking fixture for the CC-API attribute-enrichment gap on
 * `AWS::ElastiCache::ReplicationGroup`.
 *
 * ElastiCache ReplicationGroup has NO SDK provider, so it always routes through
 * Cloud Control. Pre-fix, `Fn::GetAtt(<RG>, 'PrimaryEndPoint.Address')` fell
 * through the intrinsic resolver's `constructAttribute` to the physicalId (the
 * replication-group id) instead of the real Redis hostname — so an SSM
 * Parameter (or a client connection string) built from it pointed at garbage.
 *
 * This stack deploys a cluster-mode-disabled Redis ReplicationGroup and stores
 * its `PrimaryEndPoint.Address` (capital-P EndPoint — the CFn attribute casing)
 * and `PrimaryEndPoint.Port` into SSM Parameters via Fn::GetAtt. verify.sh then
 * asserts the stored value is the real `*.cache.amazonaws.com` hostname, NOT
 * the replication-group id.
 *
 * Cheap: a single cache.t3.micro node, VPC with `natGateways: 0`.
 */
export class ElastiCacheRgStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });

    const sg = new ec2.SecurityGroup(this, 'RedisSg', {
      vpc,
      description: 'cdkd elasticache-replicationgroup-getatt fixture SG',
      allowAllOutbound: true,
    });

    const subnetGroup = new elasticache.CfnSubnetGroup(this, 'SubnetGroup', {
      description: 'cdkd elasticache-rg fixture subnet group',
      subnetIds: vpc.isolatedSubnets.map((s) => s.subnetId),
    });

    // go-to-k/cdkd#8116: the group carries an AuthToken (from a generated
    // secret, through a dynamic reference) so verify.sh can remove it:
    // CloudFormation replaces the group on that removal and fails it on a
    // named group, so cdkd must plan a (stateful, named) replacement too.
    const authToken = new secretsmanager.Secret(this, 'AuthToken', {
      secretName: 'cdkd-integ/elasticache-rg/auth-token',
      generateSecretString: { excludePunctuation: true, passwordLength: 32 },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // L1 CfnReplicationGroup (cluster-mode disabled): a single primary node, no
    // replicas, to keep deploy fast + cheap. ReplicationGroup has no core L2.
    const rg = new elasticache.CfnReplicationGroup(this, 'Redis', {
      replicationGroupDescription: 'cdkd elasticache-rg getatt fixture',
      // Named (#8116): CloudFormation refuses to replace a custom-named group.
      replicationGroupId: 'cdkd-integ-ecrg-getatt',
      engine: 'redis',
      cacheNodeType: 'cache.t3.micro',
      numCacheClusters: 1,
      automaticFailoverEnabled: false,
      // go-to-k/cdkd#7100: CDKD_TEST_RESHARD=true adds NumNodeGroups, a change
      // CloudFormation replaces on. The type is stateful, so the deploy must
      // refuse it before any call without --force-stateful-recreation.
      ...(process.env.CDKD_TEST_RESHARD === 'true' && { numNodeGroups: 1 }),
      transitEncryptionEnabled: true,
      // go-to-k/cdkd#8116: CDKD_TEST_DROP_AUTH_TOKEN=true removes AuthToken.
      ...(process.env.CDKD_TEST_DROP_AUTH_TOKEN !== 'true' && {
        authToken: authToken.secretValue.unsafeUnwrap(),
      }),
      cacheSubnetGroupName: subnetGroup.ref,
      securityGroupIds: [sg.securityGroupId],
    });
    rg.addDependency(subnetGroup);

    // go-to-k/cdkd#8739: a cluster-mode-enabled group declaring NumNodeGroups.
    // Cloud Control refused every update that re-sent the unchanged (write-only)
    // NumNodeGroups NotUpdatable "Immutable". CDKD_TEST_DROP_CLUSTER_REPLICAS=true
    // removes ReplicasPerNodeGroup, which CloudFormation applies in place.
    const clusterRg = new elasticache.CfnReplicationGroup(this, 'ClusterRedis', {
      replicationGroupDescription: 'cdkd ecrg-getatt cluster-mode group (#8739)',
      engine: 'redis',
      // CDKD_TEST_DROP_CLUSTER_ENGINE_VERSION=true removes EngineVersion (#8743): CloudFormation keeps 7.0.
      ...(process.env.CDKD_TEST_DROP_CLUSTER_ENGINE_VERSION !== 'true' && { engineVersion: '7.0' }),
      cacheNodeType: 'cache.t3.micro',
      // CDKD_TEST_DROP_CLUSTER_MODE=true removes ClusterMode alone (#8739); CloudFormation keeps it enabled.
      ...(process.env.CDKD_TEST_DROP_CLUSTER_MODE !== 'true' && { clusterMode: 'enabled' }),
      cacheParameterGroupName: 'default.redis7.cluster.on',
      automaticFailoverEnabled: true,
      numNodeGroups: 1,
      ...(process.env.CDKD_TEST_DROP_CLUSTER_REPLICAS !== 'true' && { replicasPerNodeGroup: 1 }),
      cacheSubnetGroupName: subnetGroup.ref,
      securityGroupIds: [sg.securityGroupId],
    });
    clusterRg.addDependency(subnetGroup);
    new cdk.CfnOutput(this, 'ClusterReplicationGroupId', { value: clusterRg.ref });

    // The LOAD-BEARING assertions: these SSM Parameters' Value is a
    // Fn::GetAtt against the RG's computed endpoint attributes. Pre-fix these
    // resolved to the RG id (garbage); post-fix they hold the real hostname/port.
    new ssm.CfnParameter(this, 'PrimaryAddressParam', {
      name: '/cdkd-integ/elasticache-rg/primary-endpoint-address',
      type: 'String',
      value: rg.attrPrimaryEndPointAddress,
    });
    new ssm.CfnParameter(this, 'PrimaryPortParam', {
      name: '/cdkd-integ/elasticache-rg/primary-endpoint-port',
      type: 'String',
      value: rg.attrPrimaryEndPointPort,
    });

    new cdk.CfnOutput(this, 'ReplicationGroupId', { value: rg.ref });
  }
}
