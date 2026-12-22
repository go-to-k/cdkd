import * as cdk from 'aws-cdk-lib';
import * as docdb from 'aws-cdk-lib/aws-docdb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import type { Construct } from 'constructs';

/**
 * Declare no property the SDK providers leave unwired: it routes the resource through Cloud
 * Control, skipping the path under test.
 * covers: AWS::RDS::DBInstance
 * covers: AWS::RDS::DBCluster
 * covers: AWS::DocDB::DBCluster
 */
export class GetattRdsDocdbAttributesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const name = id.toLowerCase();

    // verify.sh's cleanup finds the VPC by its Name tag when there is no state.
    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: '10.42.0.0/16',
      tags: [{ key: 'Name', value: `${id}-vpc` }],
    });
    const subnets = [0, 1].map(
      (i) =>
        new ec2.CfnSubnet(this, `Subnet${i}`, {
          vpcId: vpc.ref,
          cidrBlock: `10.42.${i}.0/24`,
          availabilityZone: cdk.Fn.select(i, cdk.Fn.getAzs()),
          tags: [{ key: 'Name', value: `${id}-subnet-${i}` }],
        })
    );
    const subnetIds = subnets.map((s) => s.ref);

    const dbSubnets = new rds.CfnDBSubnetGroup(this, 'DbSubnets', {
      dbSubnetGroupName: `${name}-db`,
      dbSubnetGroupDescription: 'cdkd #6242 integ',
      subnetIds,
    });

    // Keep backups on: RDS then reports a LatestRestorableTime.
    const cfnDb = new rds.CfnDBInstance(this, 'Db', {
      dbInstanceIdentifier: `${name}-db`,
      engine: 'postgres',
      engineVersion: '16',
      dbInstanceClass: 'db.t4g.micro',
      allocatedStorage: '20',
      masterUsername: 'cdkd',
      manageMasterUserPassword: true,
      dbSubnetGroupName: dbSubnets.ref,
      backupRetentionPeriod: 1,
    });
    cfnDb.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const cluster = new rds.CfnDBCluster(this, 'Cluster', {
      dbClusterIdentifier: `${name}-cl`,
      engine: 'aurora-postgresql',
      masterUsername: 'cdkd',
      manageMasterUserPassword: true,
      dbSubnetGroupName: dbSubnets.ref,
      storageEncrypted: true,
    });
    cluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const docdbSubnets = new docdb.CfnDBSubnetGroup(this, 'DocdbSubnets', {
      dbSubnetGroupName: `${name}-doc`,
      dbSubnetGroupDescription: 'cdkd #6242 integ',
      subnetIds,
    });
    const docCluster = new docdb.CfnDBCluster(this, 'DocCluster', {
      dbClusterIdentifier: `${name}-doc`,
      engineVersion: '5.0.0',
      masterUsername: 'cdkd',
      manageMasterUserPassword: true,
      dbSubnetGroupName: docdbSubnets.ref,
      storageEncrypted: true,
      serverlessV2ScalingConfiguration: { minCapacity: 0.5, maxCapacity: 1 },
    });
    docCluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const docInstance = new docdb.CfnDBInstance(this, 'DocInstance', {
      dbClusterIdentifier: docCluster.ref,
      dbInstanceIdentifier: `${name}-doc-1`,
      dbInstanceClass: 'db.serverless',
    });
    docInstance.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // The role and log group are named so verify.sh can prove them gone.
    const role = new iam.Role(this, 'EchoRole', {
      roleName: `${id}-echo`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });
    const logGroup = new logs.LogGroup(this, 'EchoLogs', {
      logGroupName: `/aws/lambda/${id}-echo`,
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const echo = new lambda.Function(this, 'EchoHandler', {
      functionName: `${id}-echo`,
      role,
      logGroup,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      code: lambda.Code.fromInline(`
exports.handler = async (event) => {
  if (event.RequestType === 'Delete') {
    return { Status: 'SUCCESS', PhysicalResourceId: event.PhysicalResourceId || 'echo' };
  }
  const { ServiceToken, ...props } = event.ResourceProperties || {};
  return { PhysicalResourceId: 'echo', Data: { Json: JSON.stringify(props) } };
};
`),
    });
    const getAtt = (r: cdk.CfnResource, attr: string): cdk.IResolvable => r.getAtt(attr);
    const echoed = new cdk.CustomResource(this, 'EchoAttributes', {
      serviceToken: echo.functionArn,
      properties: {
        DbEndpoint: getAtt(cfnDb, 'Endpoint'),
        DbCertificateDetails: getAtt(cfnDb, 'CertificateDetails'),
        DbStatusInfos: getAtt(cfnDb, 'StatusInfos'),
        DbReadReplicaDBInstanceIdentifiers: getAtt(cfnDb, 'ReadReplicaDBInstanceIdentifiers'),
        DbReadReplicaDBClusterIdentifiers: getAtt(cfnDb, 'ReadReplicaDBClusterIdentifiers'),
        DbDBInstanceStatus: getAtt(cfnDb, 'DBInstanceStatus'),
        DbInstanceCreateTime: getAtt(cfnDb, 'InstanceCreateTime'),
        DbLatestRestorableTime: getAtt(cfnDb, 'LatestRestorableTime'),
        DbIsStorageConfigUpgradeAvailable: getAtt(cfnDb, 'IsStorageConfigUpgradeAvailable'),
        ClEndpoint: getAtt(cluster, 'Endpoint'),
        ClReadEndpoint: getAtt(cluster, 'ReadEndpoint'),
        ClStorageEncryptionType: getAtt(cluster, 'StorageEncryptionType'),
        DbMasterUserSecretArn: cfnDb.attrMasterUserSecretSecretArn,
        ClMasterUserSecretArn: cluster.attrMasterUserSecretSecretArn,
        ...(isUpdate && {
          DocServerlessV2PlatformVersion: getAtt(docCluster, 'ServerlessV2PlatformVersion'),
        }),
      },
    });
    echoed.node.addDependency(docInstance);

    // CloudFormation accepts the change set but rejects this output during execution.
    new cdk.CfnOutput(this, 'UnsupportedClusterId', { value: docCluster.getAtt('Id').toString() });
    new cdk.CfnOutput(this, 'Echo', { value: echoed.getAttString('Json') });
    new cdk.CfnOutput(this, 'DbEndpointAddress', { value: cfnDb.attrEndpointAddress });
    new cdk.CfnOutput(this, 'DbEndpointPort', { value: cfnDb.attrEndpointPort });
    new cdk.CfnOutput(this, 'ClEndpointAddress', { value: cluster.attrEndpointAddress });
    new cdk.CfnOutput(this, 'VpcId', { value: vpc.ref });
    new cdk.CfnOutput(this, 'SubnetIds', { value: cdk.Fn.join(' ', subnetIds) });
  }
}
