import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * covers: AWS::ApiGateway::RestApi
 */
export class ApigwEndpointTypeRollbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const fail = this.node.tryGetContext('phase') === 'fail';
    const api = new apigateway.CfnRestApi(this, 'Api', {
      name: `${this.stackName}-api`,
      description: fail ? 'changed' : 'base',
      minimumCompressionSize: fail ? 200 : 100,
      endpointConfiguration: { types: [fail ? 'EDGE' : 'REGIONAL'] },
    });
    if (fail) {
      // Out of range on purpose (60..1209600): the deploy must fail after the API's update.
      new sqs.CfnQueue(this, 'Bad', { messageRetentionPeriod: 1 }).addDependency(api);
    }
  }
}
