import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as cognito from 'aws-cdk-lib/aws-cognito';

/**
 * covers: AWS::ApiGateway::Account
 * covers: AWS::ApiGateway::Authorizer
 * covers: AWS::ApiGateway::Method
 * covers: AWS::ApiGateway::Resource
 * covers: AWS::ApiGateway::Stage
 * covers: AWS::ApiGateway::Deployment
 * covers: AWS::ApiGateway::Model
 * covers: AWS::ApiGateway::RequestValidator
 */
export class ApiGatewayStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const handler = new lambda.Function(this, 'HelloHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      code: lambda.Code.fromInline(`
exports.handler = async (event) => {
  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message: "Hello from cdkd!",
      timestamp: new Date().toISOString(),
    }),
  };
};
      `.trim()),
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(10),
    });

    // cloudWatchRole stays false: CDK retains that IAM role, and its name then blocks the next
    // deploy with "already exists".
    const api = new apigateway.RestApi(this, 'HelloApi', {
      restApiName: 'cdkd-hello-api',
      description: 'A simple API Gateway + Lambda example for cdkd testing',
      cloudWatchRole: false,
      deployOptions: {
        tracingEnabled: true,
        throttlingRateLimit: 100,
        throttlingBurstLimit: 50,
        variables: {
          appVersion: '1.0.0',
          featureFlag: 'enabled',
        },
      },
      defaultCorsPreflightOptions: {
        allowOrigins: apigateway.Cors.ALL_ORIGINS,
        allowMethods: apigateway.Cors.ALL_METHODS,
      },
    });

    const helloResource = api.root.addResource('hello');
    helloResource.addMethod('GET', new apigateway.LambdaIntegration(handler));

    api.root.addProxy({
      defaultIntegration: new apigateway.LambdaIntegration(handler),
      anyMethod: true,
    });

    const removal = process.env.CDKD_TEST_REMOVAL === 'true';

    new apigateway.CfnAuthorizer(this, 'RequestAuthorizer', {
      restApiId: api.restApiId,
      type: removal ? 'TOKEN' : 'REQUEST',
      name: 'cdkd-request-authorizer',
      authType: 'custom',
      authorizerUri: `arn:aws:apigateway:${this.region}:lambda:path/2015-03-31/functions/${handler.functionArn}/invocations`,
      identitySource: 'method.request.header.Authorization',
    });

    // The rename under removal proves the update ran.
    const keepAuthorizerRole = new iam.Role(this, 'KeepAuthorizerRole', {
      assumedBy: new iam.ServicePrincipal('apigateway.amazonaws.com'),
    });
    new apigateway.CfnAuthorizer(this, 'KeepAuthorizer', {
      restApiId: api.restApiId,
      type: 'TOKEN',
      name: removal ? 'cdkd-keep-authorizer-renamed' : 'cdkd-keep-authorizer',
      authorizerUri: `arn:aws:apigateway:${this.region}:lambda:path/2015-03-31/functions/${handler.functionArn}/invocations`,
      ...(removal
        ? {}
        : {
            authType: 'custom-7538',
            authorizerCredentials: keepAuthorizerRole.roleArn,
            authorizerResultTtlInSeconds: 120,
            identitySource: 'method.request.header.X-Cdkd-Token',
            identityValidationExpression: '^cdkd-.*$',
          }),
    });

    // Pools are DESTROY because an L2 UserPool defaults to RETAIN. Their fixed names let verify.sh
    // sweep leftovers, so keep the two in step.
    const poolSwap = process.env.CDKD_TEST_AUTHORIZER_POOL_SWAP === 'true';
    const backToToken = process.env.CDKD_TEST_AUTHORIZER_BACK_TO_TOKEN === 'true';
    const poolA = new cognito.UserPool(this, 'AuthorizerPoolA', {
      userPoolName: 'cdkd-integ-apigateway-pool-a',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const poolB = new cognito.UserPool(this, 'AuthorizerPoolB', {
      userPoolName: 'cdkd-integ-apigateway-pool-b',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    new apigateway.CfnAuthorizer(this, 'PoolAuthorizer', {
      restApiId: api.restApiId,
      name: 'cdkd-pool-authorizer',
      identitySource: 'method.request.header.Authorization',
      ...(!removal || backToToken
        ? {
            type: 'TOKEN',
            authorizerUri: `arn:aws:apigateway:${this.region}:lambda:path/2015-03-31/functions/${handler.functionArn}/invocations`,
          }
        : {
            type: 'COGNITO_USER_POOLS',
            providerArns: [(poolSwap ? poolB : poolA).userPoolArn],
          }),
    });

    // L1 keeps the L2 deployment hash unchanged; deployments depend on it so none is created
    // before its integration.
    const scopeAuthorizer = new apigateway.CfnAuthorizer(this, 'ScopeAuthorizer', {
      restApiId: api.restApiId,
      name: 'cdkd-scope-authorizer',
      type: 'COGNITO_USER_POOLS',
      providerArns: [poolA.userPoolArn],
      identitySource: 'method.request.header.Authorization',
    });
    const scopedResource = new apigateway.CfnResource(this, 'ScopedResource', {
      restApiId: api.restApiId,
      parentId: api.restApiRootResourceId,
      pathPart: 'scoped',
    });
    const scopedMethod = new apigateway.CfnMethod(this, 'ScopedMethod', {
      restApiId: api.restApiId,
      resourceId: scopedResource.ref,
      httpMethod: 'GET',
      authorizationType: 'COGNITO_USER_POOLS',
      authorizerId: scopeAuthorizer.ref,
      authorizationScopes: removal ? ['cdkd/write', 'cdkd/admin'] : ['cdkd/read'],
      integration: { type: 'MOCK', requestTemplates: { 'application/json': '{"statusCode": 200}' } },
    });
    api.latestDeployment?.node.addDependency(scopedMethod);

    const petModel = api.addModel('PetModel', {
      contentType: 'application/json',
      modelName: 'Pet',
      schema: {
        schema: apigateway.JsonSchemaVersion.DRAFT4,
        title: 'Pet',
        type: apigateway.JsonSchemaType.OBJECT,
        required: ['name'],
        properties: {
          name: { type: apigateway.JsonSchemaType.STRING },
          age: { type: apigateway.JsonSchemaType.INTEGER },
        },
      },
    });
    const bodyValidator = api.addRequestValidator('BodyValidator', {
      validateRequestBody: true,
      validateRequestParameters: false,
    });
    const pets = api.root.addResource('pets');
    pets.addMethod('POST', new apigateway.LambdaIntegration(handler), {
      requestValidator: bodyValidator,
      requestModels: { 'application/json': petModel },
    });

    // A deployment needs every method's integration in place before it is created, hence the
    // dependencies.
    const describedDeployment = new apigateway.CfnDeployment(this, 'DescribedDeployment', {
      restApiId: api.restApiId,
      description: !removal
        ? 'cdkd-5391-v1'
        : process.env.CDKD_TEST_DEPLOYMENT_DESCRIPTION_REMOVAL === 'true'
          ? undefined
          : 'cdkd-5391-v2',
    });
    for (const m of api.methods) describedDeployment.node.addDependency(m);
    describedDeployment.node.addDependency(scopedMethod);

    // The Account is a region-wide singleton that destroy leaves set; verify.sh restores the prior
    // value. It finds this role by its IAM path, so keep the path.
    const accountRole = new iam.Role(this, 'AccountCloudWatchRole', {
      path: '/cdkd-integ-apigateway/',
      assumedBy: new iam.ServicePrincipal('apigateway.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'service-role/AmazonAPIGatewayPushToCloudWatchLogs'
        ),
      ],
    });
    new apigateway.CfnAccount(this, 'Account', {
      ...(removal ? {} : { cloudWatchRoleArn: accountRole.roleArn }),
    });

    new cdk.CfnOutput(this, 'ApiUrl', {
      value: api.url,
      description: 'REST API URL',
    });

    new cdk.CfnOutput(this, 'ApiId', {
      value: api.restApiId,
      description: 'REST API ID',
    });

    new cdk.CfnOutput(this, 'FunctionName', {
      value: handler.functionName,
      description: 'Lambda function name',
    });

    new cdk.CfnOutput(this, 'FunctionArn', {
      value: handler.functionArn,
      description: 'Lambda function ARN',
    });
  }
}
