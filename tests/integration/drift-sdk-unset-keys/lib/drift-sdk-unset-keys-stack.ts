import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as pipes from 'aws-cdk-lib/aws-pipes';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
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
    // go-to-k/cdkd#9286: read as unset or empty here, then set by verify.sh.
    const pool = new cognito.CfnUserPool(this, 'Pool', { userPoolName: `${this.stackName}-pool` });
    new ssm.CfnParameter(this, 'Param', { type: 'String', value: 'v', tier: 'Advanced' });
    const eventQueue = new sqs.CfnQueue(this, 'EventQueue', {});
    const pipeQueue = new sqs.CfnQueue(this, 'PipeQueue', {});
    const worker = new iam.CfnRole(this, 'WorkerRole', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: ['lambda.amazonaws.com', 'pipes.amazonaws.com'] },
            Action: 'sts:AssumeRole',
          },
        ],
      },
      policies: [
        {
          policyName: 'queues',
          policyDocument: {
            Version: '2012-10-17',
            Statement: [
              {
                Effect: 'Allow',
                Action: [
                  'sqs:ReceiveMessage',
                  'sqs:DeleteMessage',
                  'sqs:GetQueueAttributes',
                  'sqs:SendMessage',
                ],
                Resource: [eventQueue.attrArn, pipeQueue.attrArn],
              },
            ],
          },
        },
      ],
    });
    const consumer = new lambda.CfnFunction(this, 'Consumer', {
      runtime: 'nodejs20.x',
      handler: 'index.handler',
      role: worker.attrArn,
      code: { zipFile: 'exports.handler = async () => {};' },
    });
    new lambda.CfnEventSourceMapping(this, 'Esm', {
      functionName: consumer.ref,
      eventSourceArn: eventQueue.attrArn,
    });
    new pipes.CfnPipe(this, 'Pipe', {
      roleArn: worker.attrArn,
      source: pipeQueue.attrArn,
      target: eventQueue.attrArn,
      desiredState: 'STOPPED',
    });
    const api = new apigateway.CfnRestApi(this, 'Rest', { name: `${this.stackName}-rest` });
    const authorizer = new apigateway.CfnAuthorizer(this, 'Authorizer', {
      restApiId: api.ref,
      name: 'pool',
      type: 'COGNITO_USER_POOLS',
      identitySource: 'method.request.header.Authorization',
      providerArns: [pool.attrArn],
    });
    const method = new apigateway.CfnMethod(this, 'Method', {
      restApiId: api.ref,
      resourceId: api.attrRootResourceId,
      httpMethod: 'GET',
      authorizationType: 'COGNITO_USER_POOLS',
      authorizerId: authorizer.ref,
      integration: { type: 'MOCK' },
    });
    const httpApi = new apigwv2.CfnApi(this, 'HttpApi', {
      name: `${this.stackName}-http`,
      protocolType: 'HTTP',
    });
    new apigwv2.CfnAuthorizer(this, 'HttpAuthorizer', {
      apiId: httpApi.ref,
      name: 'request',
      authorizerType: 'REQUEST',
      identitySource: ['$request.header.Authorization'],
      authorizerPayloadFormatVersion: '2.0',
      authorizerUri: `arn:${this.partition}:apigateway:${this.region}:lambda:path/2015-03-31/functions/${consumer.attrArn}/invocations`,
    });
    const deployment = new apigateway.CfnDeployment(this, 'RestDeployment', { restApiId: api.ref });
    deployment.addDependency(method);
    new apigateway.CfnStage(this, 'RestStage', {
      restApiId: api.ref,
      deploymentId: deployment.ref,
      stageName: 'v1',
    });
  }
}
