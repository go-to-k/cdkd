import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import type { Construct } from 'constructs';

/** verify.sh asserts the same count. */
export const DEPLOYMENT_COUNT = 5;

/**
 * Probabilistic net for the concurrent CreateDeployment ConflictException; adding methods spaces
 * the calls out and hides it.
 * covers: AWS::ApiGateway::RestApi
 * covers: AWS::ApiGateway::Method
 * covers: AWS::ApiGateway::Deployment
 */
export class ApigwParallelDeploymentsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const api = new apigateway.CfnRestApi(this, 'Api', {
      name: 'cdkd-parallel-deployments-api',
    });
    const method = new apigateway.CfnMethod(this, 'RootGet', {
      restApiId: api.ref,
      resourceId: api.attrRootResourceId,
      httpMethod: 'GET',
      authorizationType: 'NONE',
      integration: {
        type: 'MOCK',
        requestTemplates: { 'application/json': '{"statusCode": 200}' },
      },
    });

    for (let i = 1; i <= DEPLOYMENT_COUNT; i++) {
      const deployment = new apigateway.CfnDeployment(this, `Deployment${i}`, {
        restApiId: api.ref,
        description: `cdkd-7793-parallel-${i}`,
      });
      deployment.addDependency(method);
    }

    new cdk.CfnOutput(this, 'RestApiId', { value: api.ref });
  }
}
