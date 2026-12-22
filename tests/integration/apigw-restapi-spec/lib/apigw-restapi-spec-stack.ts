import * as cdk from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

function mockGet(): Record<string, unknown> {
  return {
    get: {
      responses: { '200': { description: 'ok' } },
      'x-amazon-apigateway-integration': {
        type: 'mock',
        requestTemplates: { 'application/json': '{"statusCode": 200}' },
        responses: { default: { statusCode: '200' } },
      },
    },
  };
}

function spec(title: string, paths: string[], binaryTypes: string[] = []): Record<string, unknown> {
  return {
    openapi: '3.0.1',
    info: { title, version: '1' },
    ...(binaryTypes.length > 0 && { 'x-amazon-apigateway-binary-media-types': binaryTypes }),
    paths: Object.fromEntries(paths.map((p) => [p, mockGet()])),
  };
}

/**
 * covers: AWS::ApiGateway::RestApi
 * covers: AWS::ApiGateway::Deployment
 * covers: AWS::ApiGateway::Stage
 * covers: AWS::ApiGateway::Method
 * covers: AWS::ApiGateway::Resource
 */
export class ApigwRestApiSpecStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    const inline = new apigw.SpecRestApi(this, 'Inline', {
      apiDefinition: apigw.ApiDefinition.fromInline(
        isUpdate
          ? spec(`${this.stackName}-inline`, ['/a', '/c'])
          : spec(`${this.stackName}-inline`, ['/a', '/b'], ['image/jpeg'])
      ),
      deploy: true,
      cloudWatchRole: false,
      ...(isUpdate ? { binaryMediaTypes: ['image/png'] } : {}),
    });
    // Drop the CDK-set Name so the definition title names the API (import with no Name).
    (inline.node.defaultChild as apigw.CfnRestApi).addPropertyDeletionOverride('Name');

    const fromAsset = new apigw.SpecRestApi(this, 'FromAsset', {
      apiDefinition: apigw.ApiDefinition.fromAsset(
        `${import.meta.dirname}/../spec/${isUpdate ? 'v2' : 'v1'}.json`
      ),
      restApiName: `${this.stackName}-asset`,
      endpointTypes: [apigw.EndpointType.REGIONAL],
      deploy: true,
      cloudWatchRole: false,
    });
    if (isUpdate) {
      (fromAsset.node.defaultChild as apigw.CfnRestApi).addPropertyOverride('Mode', 'merge');
    }

    const plain = new apigw.RestApi(this, 'Plain', {
      restApiName: isUpdate ? `${this.stackName}-plain-renamed` : `${this.stackName}-plain`,
      ...(isUpdate ? {} : { description: 'kept-on-removal', binaryMediaTypes: ['image/gif'] }),
      endpointTypes: [isUpdate ? apigw.EndpointType.REGIONAL : apigw.EndpointType.EDGE],
      minCompressionSize: cdk.Size.bytes(100),
      cloudWatchRole: false,
      apiKeySourceType: isUpdate ? apigw.ApiKeySourceType.AUTHORIZER : apigw.ApiKeySourceType.HEADER,
      disableExecuteApiEndpoint: isUpdate,
      // Keep the short `execute-api:/*`: AWS returns it expanded and escaped, and drift must still
      // read it as unchanged.
      policy: new iam.PolicyDocument({
        statements: [
          new iam.PolicyStatement({
            principals: [new iam.AnyPrincipal()],
            actions: ['execute-api:Invoke'],
            resources: [isUpdate ? 'execute-api:/*/GET/*' : 'execute-api:/*'],
          }),
        ],
      }),
    });
    cdk.Tags.of(plain).add('keep', isUpdate ? 'changed' : 'original');
    if (!isUpdate) cdk.Tags.of(plain).add('drop', 'me');
    if (isUpdate) cdk.Tags.of(plain).add('added', 'new');

    new apigw.CfnRestApi(this, 'PolicyKept', {
      name: `${this.stackName}-policykept`,
      ...(isUpdate
        ? {}
        : {
            policy: {
              Version: '2012-10-17',
              Statement: [
                { Effect: 'Allow', Principal: '*', Action: 'execute-api:Invoke', Resource: 'execute-api:/*' },
              ],
            },
          }),
    });
    plain.root.addMethod('GET', new apigw.MockIntegration({
      integrationResponses: [{ statusCode: '200' }],
      requestTemplates: { 'application/json': '{"statusCode": 200}' },
    }), { methodResponses: [{ statusCode: '200' }] });
    if (isUpdate) {
      const swapMode = process.env.CDKD_TEST_RESPONSE_SWAP;
      const token = swapMode ? '' : new cdk.CfnParameter(this, 'ResponseToken', {
        type: 'String',
        noEcho: true,
        default: 'fixture-response-8698',
      }).valueAsString;
      const post = plain.root.addMethod('POST', new apigw.MockIntegration({
        integrationResponses: [
          { statusCode: '500', selectionPattern: '5..' },
          { statusCode: '400', selectionPattern: '4..', responseTemplates: { 'application/json': `error-${token}` } },
          { statusCode: '200', responseTemplates: { 'application/json': `ok-${token}` } },
        ],
        requestTemplates: { 'application/json': '{"statusCode": 200}' },
      }), { methodResponses: ['500', '400', '200'].map((statusCode) => ({ statusCode })) });
      const method = post.node.defaultChild as apigw.CfnMethod;
      method.overrideLogicalId('ResponseMethod');
      if (process.env.CDKD_TEST_RESPONSE_FAIL === 'true') {
        method.addPropertyOverride('Integration.IntegrationResponses', [
          { StatusCode: '200', ResponseTemplates: { 'application/json': `ok-${token}` } },
          { StatusCode: '500', SelectionPattern: '5x' },
          { StatusCode: '400', SelectionPattern: '4..', ResponseTemplates: { 'application/json': `error-${token}` } },
        ]);
        // Deliberate failure (no slash allowed in a path segment); the dependency lets the Method
        // update finish first.
        const failing = new apigw.CfnResource(this, 'InvalidResponsePath', {
          restApiId: plain.restApiId, parentId: plain.root.resourceId, pathPart: 'invalid/segment',
        });
        failing.addResourceDependency(method);
      }
      if (process.env.CDKD_TEST_RESPONSE_SHORT === 'true') {
        // Dropping the first member shifts the template indexes; OperationName makes both deploys
        // update this Method.
        method.addPropertyOverride('OperationName', 'ShortenedResponses');
        const model = new cdk.CfnParameter(this, 'ResponseModel', {
          type: 'String', noEcho: true, default: 'Empty',
        });
        method.addPropertyOverride('MethodResponses', [
          { Ref: 'AWS::NoValue' },
          { StatusCode: '500' },
          { StatusCode: '400' },
          { StatusCode: '200', ResponseModels: { 'application/json': model.valueAsString } },
        ]);
        method.addPropertyOverride('Integration.IntegrationResponses', [
          { Ref: 'AWS::NoValue' },
          { StatusCode: '500', SelectionPattern: '5x' },
          { StatusCode: '400', SelectionPattern: '4..', ResponseTemplates: { 'application/json': `error-${token}` } },
          { StatusCode: '200', ResponseTemplates: { 'application/json': `ok-${token}` } },
        ]);
      }
      if (swapMode) {
        // Keep each Ref unchanged and move only the defaults, so comparing by index would match
        // the old AWS order.
        const swap = swapMode === 'swap';
        const parameter = (id: string, prefix: string) => new cdk.CfnParameter(this, id, {
          type: 'String', noEcho: true, default: `${prefix}-fixture-response-8698`,
        }).valueAsString;
        method.addPropertyOverride('Integration.IntegrationResponses', [
          { StatusCode: '400', SelectionPattern: '4..', ResponseTemplates: { 'application/json': parameter('ErrorBody', swap ? 'ok' : 'error') } },
          { StatusCode: '200', ResponseTemplates: { 'application/json': parameter('OkBody', swap ? 'error' : 'ok') } },
          { StatusCode: '500', SelectionPattern: '5..' },
        ]);
      }
    }
    plain.root.addResource('items').addMethod('GET', new apigw.MockIntegration({
      integrationResponses: [{ statusCode: '200' }],
      requestTemplates: { 'application/json': '{"statusCode": 200}' },
    }), {
      methodResponses: [{ statusCode: '200' }],
      requestParameters: { 'method.request.header.X-Id8692': false },
    });

    new apigw.CfnRestApi(this, 'Clone', {
      name: `${this.stackName}-clone`,
      cloneFrom: plain.restApiId,
    });

    new cdk.CfnOutput(this, 'InlineId', { value: inline.restApiId });
    new cdk.CfnOutput(this, 'FromAssetId', { value: fromAsset.restApiId });
    new cdk.CfnOutput(this, 'PlainId', { value: plain.restApiId });
    new cdk.CfnOutput(this, 'PlainRoot', { value: plain.restApiRootResourceId });
  }
}
