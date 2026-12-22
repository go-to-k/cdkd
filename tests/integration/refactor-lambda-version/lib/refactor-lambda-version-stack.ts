import * as cdk from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

export class RefactorLambdaVersionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const gen = process.env.CDKD_TEST_UPDATE === 'true' ? 'b' : 'a';

    const fn = new lambda.Function(this, 'Fn', {
      functionName: 'cdkd-refactor-lambda-version-fn',
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(`exports.handler = async () => ({ code: '${gen}' });`),
    });
    new lambda.Alias(this, 'Live', { aliasName: 'live', version: fn.currentVersion });

    const api = new apigw.RestApi(this, 'Api', {
      restApiName: 'cdkd-refactor-lambda-version-api',
      cloudWatchRole: false,
      deployOptions: { stageName: 'live' },
    });
    api.root.addMethod(
      'GET',
      new apigw.MockIntegration({
        requestTemplates: { 'application/json': '{"statusCode": 200}' },
        integrationResponses: [
          { statusCode: '200', responseTemplates: { 'application/json': `{"code": "${gen}"}` } },
        ],
      }),
      { methodResponses: [{ statusCode: '200' }] }
    );

    const q1 = new sqs.Queue(this, 'Q1', {
      queueName: 'cdkd-refactor-lambda-version-q1',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const q2 = new sqs.Queue(this, 'Q2', {
      queueName: 'cdkd-refactor-lambda-version-q2',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const topic = new sns.Topic(this, 'Topic', { topicName: 'cdkd-refactor-lambda-version-t' });
    topic.addSubscription(new subs.SqsSubscription(gen === 'b' ? q2 : q1));

    // The permission's function must be shared by both generations: referencing an updated
    // resource would hide the hint anyway.
    const target = new lambda.Function(this, 'Target', {
      functionName: 'cdkd-refactor-lambda-version-target',
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
    });
    new lambda.CfnPermission(this, `Invoke${gen.toUpperCase()}`, {
      action: 'lambda:InvokeFunction',
      functionName: target.functionArn,
      principal: 'apigateway.amazonaws.com',
      sourceArn: api.arnForExecuteApi('GET', `/${gen}`, '*'),
    });
  }
}
