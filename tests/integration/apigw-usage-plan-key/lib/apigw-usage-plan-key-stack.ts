import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigw from 'aws-cdk-lib/aws-apigateway';

export class ApigwUsagePlanKeyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const api = new apigw.RestApi(this, 'Api', {
      restApiName: `${this.stackName}-api`,
      // No CDK CloudWatch role: it is RETAINed by default and leaks on every run.
      cloudWatchRole: false,
    });
    api.root.addMethod(
      'GET',
      new apigw.MockIntegration({
        integrationResponses: [{ statusCode: '200' }],
        requestTemplates: { 'application/json': '{"statusCode":200}' },
      }),
      { methodResponses: [{ statusCode: '200' }] }
    );

    const key = api.addApiKey('Key', { apiKeyName: `${this.stackName}-key` });
    const plan = api.addUsagePlan('Plan', {
      name: `${this.stackName}-plan`,
      throttle: { rateLimit: 50, burstLimit: 5 },
    });
    plan.addApiKey(key);
    plan.addApiStage({ stage: api.deploymentStage });

    new cdk.CfnOutput(this, 'ApiUrl', { value: api.url });
  }
}
