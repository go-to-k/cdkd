import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { crHandler, valueResource } from './shared.ts';

class NoEchoChild extends cdk.NestedStack {
  public readonly noEchoToken: string;
  public readonly plainValue: string;
  public readonly staticValue: string;

  constructor(
    scope: Construct,
    id: string,
    props: { seed: string; plainSeed: string } & cdk.NestedStackProps
  ) {
    super(scope, id, props);

    // Pinned: verify.sh reads the child's state key as `<parent>~Child`.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Child');

    const handler = crHandler(this, 'ChildCrHandler', 'cdkd-integ-crnoecho-nested-child');

    const noEchoCr = valueResource(this, 'ChildNoEchoCr', handler, {
      prefix: 'noecho-child-token',
      seed: props.seed,
      noEcho: true,
    });
    const plainCr = valueResource(this, 'ChildPlainCr', handler, {
      prefix: 'plain-child-value',
      seed: props.plainSeed,
      noEcho: false,
    });

    new cdk.CfnOutput(this, 'NoEchoToken', {
      value: noEchoCr.getAttString('Value'),
    }).overrideLogicalId('NoEchoToken');
    new cdk.CfnOutput(this, 'PlainValue', {
      value: plainCr.getAttString('Value'),
    }).overrideLogicalId('PlainValue');
    new cdk.CfnOutput(this, 'StaticValue', {
      value: 'static-child-value',
    }).overrideLogicalId('StaticValue');

    const child = this.nestedStackResource as cdk.CfnResource;
    this.noEchoToken = cdk.Token.asString(child.getAtt('Outputs.NoEchoToken'));
    this.plainValue = cdk.Token.asString(child.getAtt('Outputs.PlainValue'));
    this.staticValue = cdk.Token.asString(child.getAtt('Outputs.StaticValue'));
  }
}

/**
 * covers: AWS::CloudFormation::Stack
 * covers: AWS::CloudFormation::CustomResource
 * covers: AWS::SSM::Parameter
 * covers: AWS::Lambda::Function
 */
export class NestedParentStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const modes = (process.env['CDKD_TEST_UPDATE'] ?? '').split(',');
    const seed = modes.includes('seed') ? 'updated' : 'integ';
    const child = new NoEchoChild(this, 'NoEchoChild', {
      seed,
      plainSeed: modes.includes('plain-seed') ? 'rotated' : seed,
    });

    // Keep these properties constant across phases: the new value must reach AWS only through the
    // diff's promotion.
    new ssm.StringParameter(this, 'NoEchoParam', {
      parameterName: '/cdkd-integ/cr-noecho-nested/parent/noecho',
      stringValue: child.noEchoToken,
    });
    new ssm.StringParameter(this, 'PlainParam', {
      parameterName: '/cdkd-integ/cr-noecho-nested/parent/plain',
      stringValue: child.plainValue,
    });
    new ssm.StringParameter(this, 'StaticParam', {
      parameterName: '/cdkd-integ/cr-noecho-nested/parent/static',
      stringValue: child.staticValue,
    });
  }
}
