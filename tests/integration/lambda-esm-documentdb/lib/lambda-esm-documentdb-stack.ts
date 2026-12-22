import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as docdb from 'aws-cdk-lib/aws-docdb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

/**
 * covers: AWS::Lambda::EventSourceMapping
 * covers: AWS::DocDB::DBCluster
 * covers: AWS::DocDB::DBInstance
 */
export class LambdaEsmDocumentdbStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_UPDATE ?? '';
    const prefix = this.stackName.toLowerCase();

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 3,
      natGateways: 0,
      subnetConfiguration: [
        { cidrMask: 24, name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });

    const subnetGroup = new docdb.CfnDBSubnetGroup(this, 'SubnetGroup', {
      dbSubnetGroupDescription: 'Subnet group for the lambda-esm-documentdb fixture',
      subnetIds: vpc.isolatedSubnets.map((s) => s.subnetId),
    });
    subnetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const secret = new secretsmanager.Secret(this, 'Secret', {
      secretName: `${this.stackName}-docdb`,
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: 'cdkdadmin' }),
        generateStringKey: 'password',
        excludeCharacters: '"@/\\ \'',
        passwordLength: 24,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const cluster = new docdb.CfnDBCluster(this, 'Cluster', {
      dbClusterIdentifier: `${prefix}-cluster`,
      masterUsername: 'cdkdadmin',
      masterUserPassword: secret.secretValueFromJson('password').unsafeUnwrap(),
      dbSubnetGroupName: subnetGroup.ref,
      storageEncrypted: false,
      deletionProtection: false,
    });
    cluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const instance = new docdb.CfnDBInstance(this, 'Instance', {
      dbInstanceIdentifier: `${prefix}-db`,
      dbClusterIdentifier: cluster.ref,
      dbInstanceClass: 'db.t3.medium',
    });
    instance.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const fn = new lambda.Function(this, 'Fn', {
      functionName: `${this.stackName}-fn`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler=async()=>({});'),
    });
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          'rds:DescribeDBClusters',
          'rds:DescribeDBClusterParameters',
          'rds:DescribeDBSubnetGroups',
          'ec2:CreateNetworkInterface',
          'ec2:DescribeNetworkInterfaces',
          'ec2:DescribeVpcs',
          'ec2:DeleteNetworkInterface',
          'ec2:DescribeSubnets',
          'ec2:DescribeSecurityGroups',
        ],
        resources: ['*'],
      })
    );
    secret.grantRead(fn);

    const documentDb =
      phase === 'change'
        ? { databaseName: 'db1', collectionName: 'c2', fullDocument: 'Default' }
        : phase === 'removal'
          ? { databaseName: 'db1' }
          : { databaseName: 'db1', collectionName: 'c1', fullDocument: 'UpdateLookup' };

    const mapping = new lambda.CfnEventSourceMapping(this, 'Mapping', {
      functionName: fn.functionName,
      eventSourceArn: cdk.Stack.of(this).formatArn({
        service: 'rds',
        resource: 'cluster',
        resourceName: cluster.ref,
        arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
      }),
      enabled: false,
      batchSize: phase === '' ? 10 : 20,
      sourceAccessConfigurations: [{ type: 'BASIC_AUTH', uri: secret.secretArn }],
      documentDbEventSourceConfig: documentDb,
    });
    mapping.node.addDependency(instance);
    mapping.node.addDependency(fn.role!);
  }
}
