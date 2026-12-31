import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as appconfig from 'aws-cdk-lib/aws-appconfig';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as sns from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';

/**
 * Deployed by an older release that does not read back a method's API key requirement and request
 * validator, nor an internet gateway's tags, and creates the AppConfig environment through Cloud
 * Control.
 *
 * covers: AWS::ApiGateway::Method
 * covers: AWS::AppConfig::Environment
 * covers: AWS::EC2::InternetGateway
 */
export class DriftOlderReleaseBaselineStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const api = new apigateway.CfnRestApi(this, 'Api', { name: `${this.stackName}-${this.region}` });
    const validator = new apigateway.CfnRequestValidator(this, 'Validator', {
      restApiId: api.ref,
      name: 'params',
      validateRequestParameters: true,
    });
    const method = (name: string, httpMethod: string, integrationTimeout?: number) =>
      new apigateway.CfnMethod(this, name, {
        restApiId: api.ref,
        resourceId: api.attrRootResourceId,
        httpMethod,
        authorizationType: 'NONE',
        apiKeyRequired: true,
        requestValidatorId: validator.ref,
        requestParameters: { 'method.request.querystring.q': true },
        integration: { type: 'MOCK', timeoutInMillis: integrationTimeout },
      });
    method('Get', 'GET');
    method('Post', 'POST');
    method('Del', 'DELETE');
    method('Put', 'PUT', process.env.CDKD_TEST_UPDATE === 'true' ? 9000 : 10000);

    const gateway = new ec2.CfnInternetGateway(this, 'Gateway', {
      tags: [{ key: 'team', value: 'a' }],
    });
    gateway.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new sns.CfnTopic(this, 'Topic', { topicName: `${this.stackName}-topic` });

    const application = new appconfig.CfnApplication(this, 'App', {
      name: `${this.stackName}-${this.region}`,
    });
    new appconfig.CfnEnvironment(this, 'Env', { applicationId: application.ref, name: 'e' });
  }
}
