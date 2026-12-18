import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * RDS DBCluster with `WithExpressConfiguration` (go-to-k/cdkd#5984).
 *
 * RDS itself creates the writer instance (`<clusterId>-instance-1`,
 * db.serverless); the template declares no DBInstance. It forces port 5432
 * and IAM auth, and rejects ManageMasterUserPassword and a non-5432 Port, so
 * none is declared.
 *
 * `CDKD_TEST_UPDATE=true` raises BackupRetentionPeriod 1 -> 7 (an in-place
 * ModifyDBCluster). `CDKD_TEST_RUN_ID` tags the cluster so verify.sh's cleanup
 * can find it when no state record names it.
 *
 * go-to-k/cdkd#8475: the network mode is declared, first AGAINST express
 * configuration's own defaults, so the create proves the flags reached
 * CreateDBCluster: in the account's default VPC (`EnableVPCNetworking: true`,
 * `EnableInternetAccessGateway: false`; no subnet group declared, so RDS
 * takes the default one). `CDKD_TEST_UPDATE=true` then moves the cluster out
 * of its VPC onto an internet access gateway, both flags in one
 * ModifyDBCluster.
 *
 * go-to-k/cdkd#8475 rollback arm: `CDKD_TEST_NET=omit` declares neither flag
 * (the cluster keeps its mode), and `CDKD_TEST_NET=in-vpc` moves it into the
 * VPC; with `CDKD_TEST_FAIL=true` a queue AWS refuses (an out-of-range
 * MessageRetentionPeriod), created only after the cluster (DependsOn), fails
 * the deploy after the move, so cdkd rolls the cluster back.
 *
 * covers: AWS::RDS::DBCluster
 * covers: AWS::SQS::Queue
 */
export class RdsExpressClusterStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const runId = process.env.CDKD_TEST_RUN_ID;
    const cluster = new rds.CfnDBCluster(this, 'ExpressCluster', {
      engine: 'aurora-postgresql',
      backupRetentionPeriod: process.env.CDKD_TEST_UPDATE === 'true' ? 7 : 1,
      tags: runId ? [{ key: 'cdkd-integ-run', value: runId }] : undefined,
    });
    // aws-cdk-lib (2.275.0) has no L1 prop for it yet.
    cluster.addPropertyOverride('WithExpressConfiguration', true);
    // go-to-k/cdkd#8475: no L1 props for these in the pinned aws-cdk-lib either.
    const net = process.env.CDKD_TEST_NET;
    if (net !== 'omit') {
      const inVpc = net === 'in-vpc' || process.env.CDKD_TEST_UPDATE !== 'true';
      cluster.addPropertyOverride('EnableVPCNetworking', inVpc);
      cluster.addPropertyOverride('EnableInternetAccessGateway', !inVpc);
    }
    cluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    if (process.env.CDKD_TEST_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      failing.addDependency(cluster);
    }

    new cdk.CfnOutput(this, 'ClusterEndpoint', { value: cluster.attrEndpointAddress });
    new cdk.CfnOutput(this, 'ClusterResourceId', { value: cluster.attrDbClusterResourceId });
  }
}
