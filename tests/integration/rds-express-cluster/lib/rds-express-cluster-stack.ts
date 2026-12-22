import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * Express configuration creates the writer itself, forces port 5432 and IAM auth, and rejects
 * ManageMasterUserPassword.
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
    cluster.addPropertyOverride('WithExpressConfiguration', true);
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
