import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import type { Construct } from 'constructs';

/** How many deployments are created in parallel (verify.sh asserts the same count). */
export const DEPLOYMENT_COUNT = 5;

/**
 * go-to-k/cdkd#7793: several `AWS::ApiGateway::Deployment`s of ONE REST API,
 * created in parallel. API Gateway runs one deployment per REST API at a time
 * and refuses a concurrent `CreateDeployment` with `ConflictException: Another
 * Deployment is in progress for rest api with id <id> . Please try again
 * later.`; CloudFormation creates such a stack fine, and cdkd now retries that
 * refusal. Each deployment depends only on the method, so the DAG releases all
 * five at once.
 *
 * A PROBABILISTIC regression net, not a deterministic one: API Gateway's
 * CreateDeployment rate limit and the SDK's own retries space the calls, so
 * on a binary without the retry about half the runs went red (measured 7/14
 * at one method; 0/9 with 40 or 80 methods, which only widened the spacing).
 *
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
