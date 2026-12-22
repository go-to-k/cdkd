import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * covers: AWS::ApiGatewayV2::Api
 * covers: AWS::SSM::Parameter
 */
export class RecreateTargetReadersStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const api = new apigwv2.CfnApi(this, 'ReaderTargetApi', {
      name: `${this.stackName}-api`,
      protocolType: 'HTTP',
    });

    new ssm.CfnParameter(this, 'ApiIdByRef', {
      name: `${this.stackName}-api-id-ref`,
      type: 'String',
      value: api.ref,
    });

    new ssm.CfnParameter(this, 'ApiIdByGetAtt', {
      name: `${this.stackName}-api-id-getatt`,
      type: 'String',
      value: api.attrApiId,
    });
  }
}
