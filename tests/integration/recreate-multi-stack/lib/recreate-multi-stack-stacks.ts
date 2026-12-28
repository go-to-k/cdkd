import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * covers: AWS::ApiGatewayV2::Api
 */
export class ProducerStack extends cdk.Stack {
  readonly apiId: string;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const api = new apigwv2.CfnApi(this, 'ProducerApi', {
      name: `${this.stackName}-api`,
      protocolType: 'HTTP',
    });
    this.apiId = api.ref;
  }
}

/**
 * covers: AWS::ApiGatewayV2::Api
 * covers: AWS::SSM::Parameter
 */
export class ConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps & { producerApiId: string }) {
    super(scope, id, props);
    new apigwv2.CfnApi(this, 'ConsumerApi', {
      name: `${this.stackName}-api`,
      protocolType: 'HTTP',
    });
    new ssm.CfnParameter(this, 'ImportedApiId', {
      name: `${this.stackName}-imported-api-id`,
      type: 'String',
      value: props.producerApiId,
    });
  }
}
