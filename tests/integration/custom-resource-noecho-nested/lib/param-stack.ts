import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { crHandler, noEchoLayer, noEchoNonce, valueResource } from './shared.ts';

class ParamChild extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props: cdk.NestedStackProps) {
    super(scope, id, props);
    // Pinned: the child's cdkd state key must be `<parent>~ParamChild`.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('ParamChild');

    const token = new cdk.CfnParameter(this, 'ParentToken', { type: 'String' });
    new ssm.StringParameter(this, 'ParentTokenParam', {
      parameterName: '/cdkd-integ/cr-noecho-nested/param-child/token',
      stringValue: token.valueAsString,
    });
    // Below every needle floor: only the parameter's name can hide it in the child's log.
    const code = new cdk.CfnParameter(this, 'ParentCode', { type: 'String' });
    new ssm.StringParameter(this, 'ParentCodeParam', {
      parameterName: '/cdkd-integ/cr-noecho-nested/param-child/code',
      stringValue: cdk.Fn.join('', ['p:', code.valueAsString, '@h']),
    });
    noEchoLayer(
      this,
      'ParamChildLayer',
      'cdkd-integ-crnoecho-nested-paramchild-layer',
      token.valueAsString
    );
  }
}

/**
 * Keep in its own stack: a nested row reading a NoEcho value from state is refused on updates that
 * do not re-run that custom resource.
 * covers: AWS::CloudFormation::Stack
 * covers: AWS::CloudFormation::CustomResource
 * covers: AWS::SSM::Parameter
 * covers: AWS::Lambda::Function
 * covers: AWS::Lambda::LayerVersion
 */
export class ParamParentStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const modes = (process.env['CDKD_TEST_UPDATE'] ?? '').split(',');
    const seed = modes.includes('parent-seed') ? 'rotated' : 'integ';
    const handler = crHandler(this, 'ParamCrHandler', 'cdkd-integ-crnoecho-nested-param');

    const tokenCr = valueResource(this, 'ParentNoEchoCr', handler, {
      prefix: 'noecho-param-token',
      seed,
      noEcho: true,
      nonce: noEchoNonce(),
      shortCode: true,
    });
    new ParamChild(this, 'ParamChild', {
      parameters: {
        ParentToken: tokenCr.getAttString('Value'),
        ParentCode: tokenCr.getAttString('Code'),
      },
    });

    const idCr = valueResource(this, 'IdCr', handler, {
      prefix: 'id-value',
      seed,
      noEcho: false,
      idFromSeed: true,
    });
    new ssm.StringParameter(this, 'IdRefParam', {
      parameterName: '/cdkd-integ/cr-noecho-nested/param-parent/id-ref',
      stringValue: idCr.ref,
    });
  }
}
