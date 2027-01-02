import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as dax from 'aws-cdk-lib/aws-dax';
import * as docdb from 'aws-cdk-lib/aws-docdb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as neptune from 'aws-cdk-lib/aws-neptune';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as redshift from 'aws-cdk-lib/aws-redshift';
import type { Construct } from 'constructs';

/** Every name carries upper-case letters, which the services store in lower case. */
export class DatabaseNameCaseStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';
    const renamed = process.env.CDKD_TEST_RENAME === 'true';
    const name = (suffix: string): string => `CdkdNameCase-${suffix}`;

    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.87.0.0/24'),
      maxAzs: 2,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [{ name: 'Db', subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
    });
    const subnetIds = vpc.isolatedSubnets.map((subnet) => subnet.subnetId);
    const login = { masterUsername: 'adm', manageMasterUserPassword: true };
    const destroyed = <T extends cdk.CfnResource>(resource: T): T => {
      resource.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      return resource;
    };

    const rdsGroup = new rds.CfnDBSubnetGroup(this, 'RdsGroup', {
      dbSubnetGroupName: name('RdsGroup'),
      dbSubnetGroupDescription: 'name case',
      subnetIds,
    });
    const docdbGroup = new docdb.CfnDBSubnetGroup(this, 'DocdbGroup', {
      dbSubnetGroupName: name('DocdbGroup'),
      dbSubnetGroupDescription: 'name case',
      subnetIds,
    });
    const neptuneGroup = new neptune.CfnDBSubnetGroup(this, 'NeptuneGroup', {
      dbSubnetGroupName: name('NeptuneGroup'),
      dbSubnetGroupDescription: 'name case',
      subnetIds,
    });
    const cacheGroup = new elasticache.CfnSubnetGroup(this, renamed ? 'CacheGroupRenamed' : 'CacheGroup', {
      cacheSubnetGroupName: name('CacheGroup'),
      description: 'name case',
      subnetIds,
    });

    const description = 'name case';
    new rds.CfnDBParameterGroup(this, 'RdsParams', {
      dbParameterGroupName: name('RdsParams'),
      family: 'postgres16',
      description,
    });
    const auroraParams = new rds.CfnDBClusterParameterGroup(this, 'AuroraParams', {
      dbClusterParameterGroupName: name('AuroraParams'),
      family: process.env.CDKD_TEST_AURORA_FAMILY ?? 'aurora-postgresql16',
      description,
      parameters: { timezone: 'UTC' },
    });
    new rds.CfnOptionGroup(this, 'RdsOptions', {
      optionGroupName: name('RdsOptions'),
      engineName: 'mysql',
      majorEngineVersion: '8.4',
      optionGroupDescription: description,
    });
    new docdb.CfnDBClusterParameterGroup(this, 'DocdbParams', {
      name: name('DocdbParams'),
      family: 'docdb5.0',
      description,
      parameters: { tls: 'enabled' },
    });
    new neptune.CfnDBClusterParameterGroup(this, 'NeptuneParams', {
      name: name('NeptuneParams'),
      family: 'neptune1.3',
      description,
      parameters: { neptune_query_timeout: '60000' },
    });
    new neptune.CfnDBParameterGroup(this, 'NeptuneInstanceParams', {
      name: name('NeptuneInstanceParams'),
      family: 'neptune1.3',
      description,
      parameters: { neptune_query_timeout: '60000' },
    });
    new dax.CfnParameterGroup(this, 'DaxParams', {
      parameterGroupName: name('DaxParams'),
      description,
    });
    new dax.CfnSubnetGroup(this, renamed ? 'DaxGroupRenamed' : 'DaxGroup', {
      subnetGroupName: name('DaxGroup'),
      description,
      subnetIds,
    });
    new redshift.CfnClusterParameterGroup(this, 'RedshiftParams', {
      parameterGroupName: name('RedshiftParams'),
      parameterGroupFamily: 'redshift-1.0',
      description,
    });

    const db = destroyed(
      new rds.CfnDBInstance(this, 'Db', {
        dbInstanceIdentifier: name('Db'),
        engine: 'postgres',
        dbInstanceClass: 'db.t4g.micro',
        allocatedStorage: '20',
        backupRetentionPeriod: 0,
        dbSubnetGroupName: rdsGroup.ref,
        tags: [{ key: 'phase', value: update ? 'two' : 'one' }],
        ...login,
      })
    );
    const aurora = destroyed(
      new rds.CfnDBCluster(this, 'Aurora', {
        dbClusterIdentifier: name('Aurora'),
        engine: 'aurora-postgresql',
        dbSubnetGroupName: rdsGroup.ref,
        dbClusterParameterGroupName: auroraParams.ref,
        ...login,
      })
    );
    const docdbCluster = destroyed(
      new docdb.CfnDBCluster(this, 'Docdb', {
        dbClusterIdentifier: name('Docdb'),
        dbSubnetGroupName: docdbGroup.ref,
        ...login,
      })
    );
    if (renamed) {
      destroyed(
        new docdb.CfnDBCluster(this, 'DocdbLater', {
          dbClusterIdentifier: name('DocdbLater'),
          dbSubnetGroupName: docdbGroup.ref,
          ...login,
        })
      );
    }
    const docdbInstance = destroyed(
      new docdb.CfnDBInstance(this, 'DocdbInstance', {
        dbInstanceIdentifier: name('DocdbInstance'),
        dbClusterIdentifier: docdbCluster.ref,
        dbInstanceClass: 'db.t4g.medium',
      })
    );
    const neptuneCluster = destroyed(
      new neptune.CfnDBCluster(this, 'Neptune', {
        dbClusterIdentifier: name('Neptune'),
        dbSubnetGroupName: neptuneGroup.ref,
      })
    );
    const neptuneInstance = destroyed(
      new neptune.CfnDBInstance(this, 'NeptuneInstance', {
        dbInstanceIdentifier: name('NeptuneInstance'),
        dbClusterIdentifier: neptuneCluster.ref,
        dbInstanceClass: 'db.t4g.medium',
      })
    );
    const cache = destroyed(
      new elasticache.CfnCacheCluster(this, 'Cache', {
        clusterName: name('Cache'),
        engine: 'redis',
        cacheNodeType: 'cache.t4g.micro',
        numCacheNodes: 1,
        cacheSubnetGroupName: cacheGroup.ref,
      })
    );
    const proxyRole = new iam.Role(this, 'ProxyRole', {
      assumedBy: new iam.ServicePrincipal('rds.amazonaws.com'),
    });
    const loginArn = db.attrMasterUserSecretSecretArn;
    proxyRole.addToPolicy(
      new iam.PolicyStatement({ actions: ['secretsmanager:GetSecretValue'], resources: [loginArn] })
    );
    const proxy = new rds.CfnDBProxy(this, 'Proxy', {
      dbProxyName: name('Proxy'),
      engineFamily: 'POSTGRESQL',
      roleArn: proxyRole.roleArn,
      vpcSubnetIds: subnetIds,
      auth: [{ authScheme: 'SECRETS', secretArn: loginArn, iamAuth: 'DISABLED' }],
    });
    const endpoint = new rds.CfnDBProxyEndpoint(this, 'ProxyEndpoint', {
      dbProxyEndpointName: name('ProxyEndpoint'),
      dbProxyName: proxy.ref,
      vpcSubnetIds: subnetIds,
    });

    const alarm = (logicalId: string, namespace: string, dimension: string, ref: string): void => {
      new cloudwatch.CfnAlarm(this, logicalId, {
        namespace,
        metricName: 'CPUUtilization',
        dimensions: [{ name: dimension, value: ref }],
        comparisonOperator: 'GreaterThanThreshold',
        evaluationPeriods: 1,
        period: 60,
        statistic: 'Average',
        threshold: update ? 90 : 80,
      });
    };
    alarm('DbAlarm', 'AWS/RDS', 'DBInstanceIdentifier', db.ref);
    alarm('AuroraAlarm', 'AWS/RDS', 'DBClusterIdentifier', aurora.ref);
    alarm('DocdbAlarm', 'AWS/DocDB', 'DBClusterIdentifier', docdbCluster.ref);
    alarm('DocdbInstanceAlarm', 'AWS/DocDB', 'DBInstanceIdentifier', docdbInstance.ref);
    alarm('NeptuneAlarm', 'AWS/Neptune', 'DBClusterIdentifier', neptuneCluster.ref);
    alarm('NeptuneInstanceAlarm', 'AWS/Neptune', 'DBInstanceIdentifier', neptuneInstance.ref);
    alarm('CacheAlarm', 'AWS/ElastiCache', 'CacheClusterId', cache.ref);
    alarm('ProxyAlarm', 'AWS/RDS', 'ProxyName', proxy.ref);
    alarm('EndpointAlarm', 'AWS/RDS', 'EndpointName', endpoint.ref);
  }
}
