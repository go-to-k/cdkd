import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';

/**
 * covers: AWS::CloudFormation::CustomResource
 * covers: AWS::CloudFormation::Stack
 * covers: AWS::Lambda::Function
 */
class SecretReadingChild extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props?: cdk.NestedStackProps) {
    super(scope, id, props);
    // Pinned so the child's state key is `<parent>~Child`.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Child');

    const secretValue = new cdk.CfnParameter(this, 'SecretValue', { type: 'String' });
    secretValue.overrideLogicalId('SecretValue');
    const handlerArn = new cdk.CfnParameter(this, 'HandlerArn', { type: 'String' });
    handlerArn.overrideLogicalId('HandlerArn');

    new cdk.CustomResource(this, 'NestedReader', {
      serviceToken: handlerArn.valueAsString,
      resourceType: 'Custom::CdkdNestedReader',
      properties: { Value: secretValue.valueAsString },
    });
  }
}

export class CustomResourceResolvedSecretStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');

    const handler = new lambda.Function(this, 'EventLogger', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      code: lambda.Code.fromInline(`
exports.handler = async (event) => {
  // Deliberately logs the WHOLE event: the hazard this fixture measures.
  console.log('CR event:', JSON.stringify(event));
  return { Status: 'SUCCESS', PhysicalResourceId: event.PhysicalResourceId || 'cr-resolved-secret' };
};
`),
    });

    // Every refused reader depends on this one, so it logs first: verify.sh's positive control for
    // log ingestion.
    const plainReader = new cdk.CustomResource(this, 'PlainReader', {
      serviceToken: handler.functionArn,
      resourceType: 'Custom::CdkdPlainReader',
      properties: { Value: `not-a-secret-${modes.filter((m) => m !== '').join('+') || 'plain'}` },
    });

    // allow-mode-gated-drop: every arm deploys a fresh stack that verify.sh tears down first, so omitting it drops nothing.
    if (modes.includes('ssm-secure')) {
      const ssmReader = new cdk.CustomResource(this, 'SsmReader', {
        serviceToken: handler.functionArn,
        resourceType: 'Custom::CdkdSsmReader',
        properties: { Value: `{{resolve:ssm:/cdkd-integ/${id}/secure}}` },
      });
      ssmReader.node.addDependency(plainReader);
    }

    // allow-mode-gated-drop: every arm deploys a fresh stack that verify.sh tears down first, so omitting it drops nothing.
    if (modes.includes('update-clean') || modes.includes('update-secret')) {
      const updater = new cdk.CustomResource(this, 'SsmUpdater', {
        serviceToken: handler.functionArn,
        resourceType: 'Custom::CdkdSsmUpdater',
        properties: {
          Value: modes.includes('update-secret')
            ? `{{resolve:ssm:/cdkd-integ/${id}/secure}}`
            : 'clean-before-update',
        },
      });
      updater.node.addDependency(plainReader);
    }

    // allow-mode-gated-drop: every arm deploys a fresh stack that verify.sh tears down first, so omitting it drops nothing.
    if (modes.includes('nested')) {
      const child = new SecretReadingChild(this, 'Child', {
        parameters: {
          SecretValue: `{{resolve:secretsmanager:cdkd-integ/${id}/nested:SecretString:::}}`,
          HandlerArn: handler.functionArn,
        },
      });
      child.node.addDependency(handler);
      child.node.addDependency(plainReader);
    }
  }
}
