import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as appsync from 'aws-cdk-lib/aws-appsync';
import * as s3vectors from 'aws-cdk-lib/aws-s3vectors';

/**
 * Consecutive deploys must declare different values: a NO_CHANGE resource is never provisioned, so
 * cannot flip.
 */
const VALUE_BY_PHASE: Record<string, 'a' | 'b'> = {
  base: 'a',
  seed: 'b',
  pinned: 'a',
  flip: 'b',
};

const AUTHORIZER_TTL: Record<'a' | 'b', number> = { a: 300, b: 120 };

/**
 * Keep tested resources unreferenced. The authorizer's function need not exist, as nothing calls
 * the API.
 * covers: AWS::ApiGatewayV2::Stage
 * covers: AWS::ApiGatewayV2::Integration
 * covers: AWS::ApiGatewayV2::Route
 * covers: AWS::ApiGatewayV2::Authorizer
 * covers: AWS::AppSync::GraphQLApi
 * covers: AWS::S3Vectors::VectorBucket
 */
export class CcToSdkRerouteCommonTypes8Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_PHASE ?? 'base';
    const value = VALUE_BY_PHASE[phase] ?? 'a';
    const removed = phase === 'removed';

    const api = new apigwv2.CfnApi(this, 'RerouteHttpApi', {
      name: 'cdkd-reroute-common-types-8',
      protocolType: 'HTTP',
      description: 'cdkd sticky-CC reroute batch 8',
    });
    api.overrideLogicalId('RerouteHttpApi');

    new cdk.CfnOutput(this, 'HttpApiId', { value: api.ref });
    if (removed) return;

    const stage = new apigwv2.CfnStage(this, 'RerouteStage', {
      apiId: api.ref,
      stageName: 'reroute',
      description: `phase-${value}`,
    });
    stage.overrideLogicalId('RerouteStage');

    const integration = new apigwv2.CfnIntegration(this, 'RerouteIntegration', {
      apiId: api.ref,
      integrationType: 'HTTP_PROXY',
      integrationMethod: 'GET',
      integrationUri: 'https://example.com',
      payloadFormatVersion: '1.0',
      description: `phase-${value}`,
    });
    integration.overrideLogicalId('RerouteIntegration');

    const route = new apigwv2.CfnRoute(this, 'RerouteRoute', {
      apiId: api.ref,
      routeKey: 'GET /reroute',
      operationName: `phase-${value}`,
    });
    route.overrideLogicalId('RerouteRoute');

    const authorizer = new apigwv2.CfnAuthorizer(this, 'RerouteAuthorizer', {
      apiId: api.ref,
      name: 'cdkd-reroute-ct8-authorizer',
      authorizerType: 'REQUEST',
      authorizerPayloadFormatVersion: '2.0',
      enableSimpleResponses: true,
      identitySource: ['$request.header.Authorization'],
      authorizerUri: `arn:${this.partition}:apigateway:${this.region}:lambda:path/2015-03-31/functions/arn:${this.partition}:lambda:${this.region}:${this.account}:function:cdkd-reroute-ct8-none/invocations`,
      authorizerResultTtlInSeconds: AUTHORIZER_TTL[value],
    });
    authorizer.overrideLogicalId('RerouteAuthorizer');

    const graphqlApi = new appsync.CfnGraphQLApi(this, 'RerouteGraphQLApi', {
      name: 'cdkd-reroute-ct8-gql',
      authenticationType: 'API_KEY',
      xrayEnabled: value === 'b',
    });
    graphqlApi.overrideLogicalId('RerouteGraphQLApi');

    const vectorBucket = new s3vectors.CfnVectorBucket(this, 'RerouteVectorBucket', {
      vectorBucketName: 'cdkd-reroute-ct8-vb',
      tags: [{ key: 'phase', value: `phase-${value}` }],
    });
    vectorBucket.overrideLogicalId('RerouteVectorBucket');

    new cdk.CfnOutput(this, 'StageRef', { value: stage.ref });
    new cdk.CfnOutput(this, 'IntegrationRef', { value: integration.ref });
    new cdk.CfnOutput(this, 'RouteRef', { value: route.ref });
    new cdk.CfnOutput(this, 'AuthorizerRef', { value: authorizer.ref });
    new cdk.CfnOutput(this, 'GraphQLApiRef', { value: graphqlApi.ref });
    new cdk.CfnOutput(this, 'GraphQLApiId', { value: graphqlApi.attrApiId });
    new cdk.CfnOutput(this, 'VectorBucketRef', { value: vectorBucket.ref });
  }
}
