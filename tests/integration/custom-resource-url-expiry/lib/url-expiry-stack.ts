import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as cr from 'aws-cdk-lib/custom-resources';

export class UrlExpiryStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const onEventHandler = new lambda.Function(this, 'OnEvent', {
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: 'index.handler',
      code: lambda.Code.fromInline(`
def handler(event, context):
    return {'PhysicalResourceId': 'cdkd-integ-url-expiry'}
`),
    });

    const isCompleteHandler = new lambda.Function(this, 'IsComplete', {
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: 'index.handler',
      code: lambda.Code.fromInline(`
import time

def handler(event, context):
    if event['RequestType'] == 'Delete':
        return {'IsComplete': True}
    if time.time() < int(event['ResourceProperties']['DoneAt']):
        return {'IsComplete': False}
    return {'IsComplete': True, 'Data': {'Result': 'answered'}}
`),
    });

    const provider = new cr.Provider(this, 'Provider', {
      onEventHandler,
      isCompleteHandler,
      queryInterval: cdk.Duration.seconds(10),
      totalTimeout: cdk.Duration.minutes(30),
    });

    // Epoch seconds. verify.sh deploys the provider alone first, so that the request is sent early
    // in the life of the short credentials.
    const doneAt = process.env['CDKD_INTEG_DONE_AT'];
    if (doneAt !== undefined && doneAt !== '') {
      const slow = new cdk.CustomResource(this, 'Slow', {
        serviceToken: provider.serviceToken,
        resourceType: 'Custom::CdkdIntegSlow',
        properties: { DoneAt: doneAt },
      });
      new cdk.CfnOutput(this, 'Result', { value: slow.getAttString('Result') });
    }
  }
}
