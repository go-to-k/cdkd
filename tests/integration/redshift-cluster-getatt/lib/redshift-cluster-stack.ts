import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as redshift from 'aws-cdk-lib/aws-redshift';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

/**
 * Failure-seeking fixture for the CC-API attribute-enrichment gap on
 * `AWS::Redshift::Cluster`.
 *
 * Redshift Cluster has NO SDK provider, so it always routes through Cloud
 * Control. Pre-fix, `Fn::GetAtt(<Cluster>, 'Endpoint.Address')` /
 * `Endpoint.Port` fell through the intrinsic resolver's `constructAttribute`
 * to the physicalId (the cluster identifier) instead of the real
 * `*.redshift.amazonaws.com` endpoint — so a JDBC/ODBC connection string built
 * from it pointed at garbage.
 *
 * This stack deploys a single-node `ra3.large` cluster (smallest orderable), with
 * AWS-managed master credentials (no literal password in the fixture), and
 * stores its `Endpoint.Address` / `Endpoint.Port` into SSM Parameters via
 * Fn::GetAtt. verify.sh asserts the stored value is the real endpoint hostname.
 */
export class RedshiftClusterStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';
    // go-to-k/cdkd#8800: 3 declares audit logging, 4 removes it, 5 changes only Tags.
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

    // Audit-log destination (go-to-k/cdkd#8800), present from the create so the
    // logging phases change only the cluster. verify.sh empties it before destroy.
    const logBucket = new s3.Bucket(this, 'LogBucket', {
      // verify.sh names it once per run (go-to-k/cdkd#8800); a bare synth gets a generated name.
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

    // L1 CfnCluster: single-node ra3.large, AWS-managed master password
    // (manageMasterPassword) so no literal secret is committed. Redshift has
    // no core L2.
    const cluster = new redshift.CfnCluster(this, 'Cluster', {
      // Explicit identifier: Redshift requires it to start with a letter and
      // contain only lowercase letters, digits, and single hyphens. Without
      // this, the CC-API physical id (CDK-generated) is rejected at CREATE
      // with "ClusterIdentifier is not a valid identifier".
      clusterIdentifier: 'cdkdredshift-getatt',
      clusterType: 'single-node',
      // ra3.large is the smallest single-node-capable orderable node type;
      // the legacy dc2.large is no longer orderable (AWS returns
      // "Invalid node type: dc2.large").
      nodeType: 'ra3.large',
      dbName: 'cdkddb',
      masterUsername: 'cdkdadmin',
      manageMasterPassword: true,
      clusterSubnetGroupName: subnetGroup.ref,
      vpcSecurityGroupIds: [sg.securityGroupId],
      publiclyAccessible: false,
      // go-to-k/cdkd#8579: cross-region snapshot copy, and an update that
      // changes only its retention period. Pre-fix the update failed with
      // "No S3 bucket has been specified" where CloudFormation succeeds.
      destinationRegion: copyRegion,
      snapshotCopyManual: true,
      snapshotCopyRetentionPeriod: phase >= 2 ? 2 : 1,
      // go-to-k/cdkd#8800: after the removal (phase 4) the read model still
      // holds the bucket, and pre-fix the Tags-only phase 5 turned logging back on.
      loggingProperties:
        phase === 3 ? { bucketName: logBucket.bucketName, s3KeyPrefix: 'rs/' } : undefined,
      tags: phase >= 5 ? [{ key: 'cdkd-phase', value: '5' }] : undefined,
      // go-to-k/cdkd#8807: a declared window that phase 6's drift --revert restores.
      // Pre-fix the revert's read-back bag carried LoggingProperties and the
      // handler turned logging back on.
      preferredMaintenanceWindow: phase >= 6 ? 'sun:08:00-sun:08:30' : undefined,
    });
    cluster.addDependency(subnetGroup);
    cluster.addDependency(logBucket.policy!.node.defaultChild as cdk.CfnResource);

    // LOAD-BEARING: these SSM Parameters' Value is a Fn::GetAtt against the
    // cluster's computed endpoint. Pre-fix they resolved to the cluster id
    // (garbage); post-fix they hold the real endpoint hostname/port.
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
