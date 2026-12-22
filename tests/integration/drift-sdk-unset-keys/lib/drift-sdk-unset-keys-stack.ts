import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

export class DriftSdkUnsetKeysStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new cloudwatch.CfnAlarm(this, 'Alarm', {
      namespace: 'Cdkd/Drift',
      metricName: 'Latency',
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 1,
      threshold: 10,
      period: 60,
      statistic: 'Average',
    });
    const queue = new sqs.CfnQueue(this, 'Queue', {});
    // No subscription may target Dlq, so no sibling can write it.
    new sqs.CfnQueue(this, 'Dlq', {});
    const bucket = new s3.CfnBucket(this, 'Bucket', {});
    bucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const topic = new sns.CfnTopic(this, 'Topic', {});
    new sns.CfnSubscription(this, 'Sub', {
      topicArn: topic.ref,
      protocol: 'sqs',
      endpoint: queue.attrArn,
    });
    const role = new iam.CfnRole(this, 'FnRole', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          { Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' },
        ],
      },
    });
    const userPath = process.env['CDKD_INTEG_USER_PATH'];
    new iam.CfnUser(this, 'User', userPath ? { path: userPath } : {});
    new lambda.CfnFunction(this, 'Fn', {
      runtime: 'nodejs20.x',
      handler: 'index.handler',
      role: role.attrArn,
      code: { zipFile: 'exports.handler = async () => {};' },
    });
    new ecs.CfnCluster(this, 'Cluster', {});
    new kms.CfnKey(this, 'Key', { pendingWindowInDays: 7 });
    const wsApi = new apigwv2.CfnApi(this, 'WsApi', {
      name: `${this.stackName}-ws`,
      protocolType: 'WEBSOCKET',
      routeSelectionExpression: '$request.body.action',
    });
    new apigwv2.CfnRoute(this, 'WsRoute', { apiId: wsApi.ref, routeKey: '$connect' });
    const group = new logs.CfnLogGroup(this, 'DestGroup', { retentionInDays: 1 });
    new logs.CfnDeliveryDestination(this, 'Dest', {
      name: `${this.stackName}-dest`,
      destinationResourceArn: group.attrArn,
    });
  }
}
