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
 * `cdkd export` over everyday CDK shapes (go-to-k/cdkd#7437). Each one used to
 * block the export:
 *
 * - `userPool.addClient()` / `addDomain()`: composite identifiers
 *   `[UserPoolId, ClientId]` / `[UserPoolId, Domain]`;
 * - an `HttpUserPoolAuthorizer`: composite identifier `[AuthorizerId, ApiId]`;
 * - `topic.addSubscription(new SqsSubscription(queue))`: the queue policy it
 *   adds is a type CloudFormation cannot import, so the export pre-deletes it
 *   and phase 2 re-creates it;
 * - `topic.addToResourcePolicy()`: the same for its `AWS::SNS::TopicPolicy`.
 *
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

    // A Cognito domain prefix is global across accounts: verify.sh passes one
    // carrying the account id, the same for the deploy and the export synth.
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
    // A topic policy verify.sh finds by its Sid after the export.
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
