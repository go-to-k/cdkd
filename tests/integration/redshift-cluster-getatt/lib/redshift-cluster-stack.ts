import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as redshift from 'aws-cdk-lib/aws-redshift';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

export class RedshiftClusterStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';
    const phase = Number(process.env.CDKD_TEST_PHASE ?? (update ? 2 : 1));
    const copyRegion = this.region === 'us-west-2' ? 'us-east-2' : 'us-west-2';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });

    const sg = new ec2.SecurityGroup(this, 'RedshiftSg', {
      vpc,
      description: 'cdkd redshift-cluster-getatt fixture SG',
      allowAllOutbound: true,
    });

    const subnetGroup = new redshift.CfnClusterSubnetGroup(this, 'SubnetGroup', {
      description: 'cdkd redshift-cluster-getatt fixture subnet group',
      subnetIds: vpc.isolatedSubnets.map((s) => s.subnetId),
    });

    const logBucket = new s3.Bucket(this, 'LogBucket', {
      bucketName: process.env.CDKD_TEST_LOG_BUCKET,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    logBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal('redshift.amazonaws.com')],
        actions: ['s3:PutObject', 's3:GetBucketAcl'],
        resources: [logBucket.bucketArn, logBucket.arnForObjects('*')],
      })
    );

    const cluster = new redshift.CfnCluster(this, 'Cluster', {
      // Explicit: the CDK-generated physical id is rejected by Redshift as a ClusterIdentifier at
      // CREATE.
      clusterIdentifier: 'cdkdredshift-getatt',
      clusterType: 'single-node',
      // ra3.large is the smallest orderable single-node type; dc2.large is no longer orderable.
      nodeType: 'ra3.large',
      dbName: 'cdkddb',
      masterUsername: 'cdkdadmin',
      manageMasterPassword: true,
      clusterSubnetGroupName: subnetGroup.ref,
      vpcSecurityGroupIds: [sg.securityGroupId],
      publiclyAccessible: false,
      encrypted: true,
      destinationRegion: phase === 8 ? undefined : copyRegion,
      snapshotCopyGrantName: process.env.CDKD_TEST_COPY_GRANT,
      snapshotCopyManual: true,
      snapshotCopyRetentionPeriod: phase >= 2 ? 2 : 1,
      loggingProperties:
        phase === 3 ? { bucketName: logBucket.bucketName, s3KeyPrefix: 'rs/' } : undefined,
      tags: phase >= 5 ? [{ key: 'cdkd-phase', value: phase >= 7 ? '7' : '5' }] : undefined,
      preferredMaintenanceWindow: phase >= 6 ? 'sun:08:00-sun:08:30' : undefined,
    });
    cluster.addDependency(subnetGroup);
    cluster.addDependency(logBucket.policy!.node.defaultChild as cdk.CfnResource);

    new ssm.CfnParameter(this, 'EndpointAddressParam', {
      name: '/cdkd-integ/redshift-cluster/endpoint-address',
      type: 'String',
      value: cluster.attrEndpointAddress,
    });
    new ssm.CfnParameter(this, 'EndpointPortParam', {
      name: '/cdkd-integ/redshift-cluster/endpoint-port',
      type: 'String',
      value: cluster.attrEndpointPort,
    });

    new cdk.CfnOutput(this, 'ClusterId', { value: cluster.ref });
  }
}
