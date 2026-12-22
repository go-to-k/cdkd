import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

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

    const authToken = new secretsmanager.Secret(this, 'AuthToken', {
      secretName: 'cdkd-integ/elasticache-rg/auth-token',
      generateSecretString: { excludePunctuation: true, passwordLength: 32 },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const rg = new elasticache.CfnReplicationGroup(this, 'Redis', {
      replicationGroupDescription: 'cdkd elasticache-rg getatt fixture',
      // Named on purpose: CloudFormation refuses to replace a custom-named group.
      replicationGroupId: 'cdkd-integ-ecrg-getatt',
      engine: 'redis',
      cacheNodeType: 'cache.t3.micro',
      numCacheClusters: 1,
      automaticFailoverEnabled: false,
      ...(process.env.CDKD_TEST_RESHARD === 'true' && { numNodeGroups: 1 }),
      transitEncryptionEnabled: true,
      ...(process.env.CDKD_TEST_DROP_AUTH_TOKEN !== 'true' && {
        authToken: authToken.secretValue.unsafeUnwrap(),
      }),
      cacheSubnetGroupName: subnetGroup.ref,
      securityGroupIds: [sg.securityGroupId],
    });
    rg.addDependency(subnetGroup);

    const clusterRg = new elasticache.CfnReplicationGroup(this, 'ClusterRedis', {
      replicationGroupDescription: 'cdkd ecrg-getatt cluster-mode group (#8739)',
      engine: 'redis',
      ...(process.env.CDKD_TEST_DROP_CLUSTER_ENGINE_VERSION !== 'true' && { engineVersion: '7.0' }),
      cacheNodeType: 'cache.t3.micro',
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
