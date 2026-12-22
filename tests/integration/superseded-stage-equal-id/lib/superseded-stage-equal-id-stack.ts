import * as cdk from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import type { Construct } from 'constructs';

/** covers: AWS::ApiGateway::RestApi, AWS::ApiGateway::Method, AWS::ApiGateway::Deployment, AWS::ApiGateway::Stage */
export class SupersededStageEqualIdStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const onB = process.env.CDKD_TEST_UPDATE === 'v2';
    const runId = process.env.CDKD_INTEG_RUN_ID ?? 'unset';
    const api = (name: string): { rest: apigw.CfnRestApi; deployment: apigw.CfnDeployment } => {
      const rest = new apigw.CfnRestApi(this, `Api${name}`, {
        name: `cdkd-integ-superseded-stage-${runId}-${name}`,
      });
      const method = new apigw.CfnMethod(this, `Get${name}`, {
        restApiId: rest.ref,
        resourceId: rest.attrRootResourceId,
        httpMethod: 'GET',
        authorizationType: 'NONE',
        integration: {
          type: 'MOCK',
          requestTemplates: { 'application/json': '{"statusCode":200}' },
        },
      });
      const deployment = new apigw.CfnDeployment(this, `Deployment${name}`, {
        restApiId: rest.ref,
      });
      deployment.node.addDependency(method);
      return { rest, deployment };
    };
    const a = api('A');
    const b = api('B');
    const target = onB ? b : a;
    new apigw.CfnStage(this, 'Stage', {
      restApiId: target.rest.ref,
      deploymentId: target.deployment.ref,
      stageName: 'prod',
    });
  }
}
