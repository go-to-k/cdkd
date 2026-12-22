import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigw from 'aws-cdk-lib/aws-apigateway';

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
 * covers: AWS::ApiGateway::Authorizer
 * covers: AWS::ApiGateway::Stage
 * covers: AWS::ApiGateway::Method
 */
export class CcToSdkRerouteCommonTypes7Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_PHASE ?? 'base';
    const value = VALUE_BY_PHASE[phase] ?? 'a';
    const removed = phase === 'removed';

    const api = new apigw.CfnRestApi(this, 'RerouteApi', {
      name: 'cdkd-reroute-common-types-7',
      description: 'cdkd sticky-CC reroute batch 7',
    });
    api.overrideLogicalId('RerouteApi');

    const deployment = new apigw.CfnDeployment(this, 'RerouteDeployment', {
      restApiId: api.ref,
      description: 'cdkd sticky-CC reroute batch 7',
    });
    deployment.overrideLogicalId('RerouteDeployment');

    new cdk.CfnOutput(this, 'RestApiId', { value: api.ref });
    new cdk.CfnOutput(this, 'RootResourceId', { value: api.attrRootResourceId });
    if (removed) return;

    const method = new apigw.CfnMethod(this, 'RerouteMethod', {
      restApiId: api.ref,
      resourceId: api.attrRootResourceId,
      httpMethod: 'GET',
      authorizationType: 'NONE',
      operationName: `phase-${value}`,
      integration: {
        type: 'MOCK',
        requestTemplates: { 'application/json': '{"statusCode": 200}' },
      },
      methodResponses: [{ statusCode: '200' }],
    });
    method.overrideLogicalId('RerouteMethod');

    // API Gateway refuses a deployment of an API with no method.
    deployment.addDependency(method);

    const stage = new apigw.CfnStage(this, 'RerouteStage', {
      restApiId: api.ref,
      stageName: 'reroute',
      deploymentId: deployment.ref,
      description: `phase-${value}`,
    });
    stage.overrideLogicalId('RerouteStage');

    const authorizer = new apigw.CfnAuthorizer(this, 'RerouteAuthorizer', {
      restApiId: api.ref,
      name: 'cdkd-reroute-ct7-authorizer',
      type: 'TOKEN',
      identitySource: 'method.request.header.Authorization',
      authorizerUri: `arn:${this.partition}:apigateway:${this.region}:lambda:path/2015-03-31/functions/arn:${this.partition}:lambda:${this.region}:${this.account}:function:cdkd-reroute-ct7-none/invocations`,
      authorizerResultTtlInSeconds: AUTHORIZER_TTL[value],
    });
    authorizer.overrideLogicalId('RerouteAuthorizer');

    new cdk.CfnOutput(this, 'StageRef', { value: stage.ref });
    new cdk.CfnOutput(this, 'AuthorizerRef', { value: authorizer.ref });
  }
}
