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

/**
 * go-to-k/cdkd#8234: three SDK provider families, none declaring the property
 * `verify.sh` sets out of band (each measured omitted by its read while unset
 * and returned once set):
 *
 * - `Queue` (`AWS::SQS::Queue`): `RedriveAllowPolicy`.
 * - `Sub` (`AWS::SNS::Subscription`, SQS protocol): `FilterPolicy`.
 * - `Fn` (`AWS::Lambda::Function`): `ReservedConcurrentExecutions`.
 * - `User` (`AWS::IAM::User`, go-to-k/cdkd#8283): `Tags`, which the capture
 *   right after cdkd's own write used to drop when the template declared none.
 * - go-to-k/cdkd#8448, schema write-only keys each read reports whenever set:
 *   `Cluster` (`AWS::ECS::Cluster`) `ServiceConnectDefaults`, `Key`
 *   (`AWS::KMS::Key`) `RotationPeriodInDays`, `WsRoute`
 *   (`AWS::ApiGatewayV2::Route`) `RequestParameters`, `Dest`
 *   (`AWS::Logs::DeliveryDestination`) `DeliveryDestinationPolicy`.
 * - go-to-k/cdkd#8568, keys each read recorded EMPTY rather than leaving out:
 *   `Bucket` (`AWS::S3::Bucket`) `WebsiteConfiguration` and `Tags`, `Dlq`
 *   `Tags` and `RedrivePolicy` (to `Queue`), `Fn` and `Key` `Tags`.
 */
export class DriftSdkUnsetKeysStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    // Restoring Statistic displaces an out-of-band ExtendedStatistic (#8266).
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
    // The queue `verify.sh` attaches `Queue` to as a dead-letter queue out of
    // band (#8568); no subscription targets it, so no sibling may write it.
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
    // `verify.sh` sets CDKD_INTEG_USER_PATH for a deploy that writes the user
    // while it holds an out-of-band tag (the capture must keep it, #8283).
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
