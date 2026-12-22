import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';

/**
 * covers: AWS::CloudFormation::CustomResource
 * covers: AWS::Lambda::Function
 */
export class CrMaskedServiceTokenStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const withDependent = modes.includes('masked-dependent');
    const withReferenceDependent = modes.includes('reference-dependent');

    // Keep the response without `Status`: cdkd must copy `NoEcho` onto the envelope it synthesizes
    // for this shape.
    const handler = new lambda.Function(this, 'EchoHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      code: lambda.Code.fromInline(`
exports.handler = async (event) => {
  console.log('CR event:', JSON.stringify(event));
  const props = event.ResourceProperties || {};
  if (event.RequestType === 'Delete') {
    return {
      Status: 'SUCCESS',
      PhysicalResourceId: event.PhysicalResourceId || 'cr-masked-token',
    };
  }
  if (props.Role === 'producer') {
    return {
      PhysicalResourceId: 'cr-masked-token-producer',
      Data: { ServiceTokenEcho: props.ServiceToken },
      NoEcho: true,
    };
  }
  return { PhysicalResourceId: 'cr-masked-token-dependent', Data: {} };
};
`),
    });

    const producer = new cdk.CustomResource(this, 'EchoProducer', {
      serviceToken: handler.functionArn,
      resourceType: 'Custom::CdkdMaskedTokenProducer',
      properties: { Role: 'producer' },
    });

    // allow-mode-gated-drop: every later deploy starts from an orphaned, empty stack, so omitting it drops nothing.
    if (withReferenceDependent) {
      const referenceDependent = new cdk.CustomResource(this, 'ReferenceDependent', {
        serviceToken: cdk.SecretValue.secretsManager(`cdkd-integ/${id}/service-token`).unsafeUnwrap(),
        resourceType: 'Custom::CdkdSecretTokenDependent',
        properties: { Role: 'dependent' },
      });
      referenceDependent.node.addDependency(handler);
    }

    // allow-mode-gated-drop: every later deploy starts from an orphaned, empty stack, so omitting it drops nothing.
    if (withDependent) {
      new cdk.CustomResource(this, 'MaskedDependent', {
        serviceToken: handler.functionArn,
        resourceType: 'Custom::CdkdMaskedTokenDependent',
        properties: {
          Role: 'dependent',
          Upstream: producer.getAttString('ServiceTokenEcho'),
        },
      });
    }
  }
}
