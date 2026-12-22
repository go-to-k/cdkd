import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpUserPoolAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpUrlIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * covers: AWS::Cognito::UserPool
 * covers: AWS::Cognito::UserPoolClient
 * covers: AWS::Cognito::UserPoolDomain
 * covers: AWS::ApiGatewayV2::Api
 * covers: AWS::ApiGatewayV2::Authorizer
 * covers: AWS::ApiGatewayV2::Route
 * covers: AWS::ApiGatewayV2::Integration
 * covers: AWS::ApiGatewayV2::Stage
 * covers: AWS::SNS::Topic
 * covers: AWS::SNS::Subscription
 * covers: AWS::SQS::Queue
 * covers: AWS::SQS::QueuePolicy
 * covers: AWS::SNS::TopicPolicy
 */
export class ExportCommonShapesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // A Cognito domain prefix is global; deploy and export synth must get the same value.
    const domainPrefix =
      process.env['CDKD_EXPORT_SHAPES_DOMAIN_PREFIX'] ??
      `cdkd-export-shapes-${process.env['CDK_DEFAULT_ACCOUNT'] ?? 'local'}`;

    const pool = new cognito.UserPool(this, 'Pool', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const client = pool.addClient('Web');
    pool.addDomain('Domain', { cognitoDomain: { domainPrefix } });

    const api = new apigwv2.HttpApi(this, 'Http');
    api.addRoutes({
      path: '/me',
      methods: [apigwv2.HttpMethod.GET],
      integration: new HttpUrlIntegration('Upstream', 'https://example.com'),
      authorizer: new HttpUserPoolAuthorizer('Jwt', pool, { userPoolClients: [client] }),
    });

    const topic = new sns.Topic(this, 'Topic');
    const queue = new sqs.Queue(this, 'Queue', { removalPolicy: cdk.RemovalPolicy.DESTROY });
    topic.addSubscription(new subs.SqsSubscription(queue));
    topic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'CdkdExportShapesPublish',
        actions: ['sns:Publish'],
        principals: [new iam.ServicePrincipal('events.amazonaws.com')],
        resources: [topic.topicArn],
      })
    );

    new cdk.CfnOutput(this, 'UserPoolId', { value: pool.userPoolId });
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: client.userPoolClientId });
    new cdk.CfnOutput(this, 'DomainPrefix', { value: domainPrefix });
    new cdk.CfnOutput(this, 'HttpApiId', { value: api.apiId });
    new cdk.CfnOutput(this, 'TopicArn', { value: topic.topicArn });
    new cdk.CfnOutput(this, 'QueueUrl', { value: queue.queueUrl });
  }
}
