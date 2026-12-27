import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

export const NOECHO_PARAM_EXPORT_NAME = 'CdkdCrNoEchoNestedParamValue';
export const SHORT_NOECHO_EXPORT_NAME = 'CdkdCrNoEchoNestedShortValue';

class ParamValueChild extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props: cdk.NestedStackProps) {
    super(scope, id, props);
    // Pinned: the child's cdkd state key must be `<parent>~ParamValueChild`.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('ParamValueChild');
    const value = new cdk.CfnParameter(this, 'ParentValue', { type: 'String' });
    new ssm.StringParameter(this, 'ChildValue', {
      parameterName: '/cdkd-integ/cr-noecho-nested/paramvalue-child/value',
      stringValue: value.valueAsString,
    });
    new cdk.CfnOutput(this, 'ChildEcho', { value: value.valueAsString }).overrideLogicalId(
      'ChildEcho'
    );
  }
}

/**
 * Keep apart from ParamParentStack: this re-sent nested row would get that stack refused when its
 * NoEcho custom resource does not re-run.
 * covers: AWS::CloudFormation::Stack
 * covers: AWS::SSM::Parameter
 */
export class ParamValueStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const secret = new cdk.CfnParameter(this, 'NoEchoValue', {
      type: 'String',
      noEcho: true,
      // Must match PARAMVALUE_TOKEN in verify.sh.
      default: 'noecho-paramvalue-token-integ',
    });
    secret.overrideLogicalId('NoEchoValue');
    new ParamValueChild(this, 'ParamValueChild', {
      parameters: { ParentValue: secret.valueAsString },
    });
    new ssm.StringParameter(this, 'SameStackValue', {
      parameterName: '/cdkd-integ/cr-noecho-nested/paramvalue/value',
      stringValue: secret.valueAsString,
    });
    new cdk.CfnOutput(this, 'NoEchoParamExport', {
      value: secret.valueAsString,
      exportName: NOECHO_PARAM_EXPORT_NAME,
    }).overrideLogicalId('NoEchoParamExport');
    // Below the 4-character needle floor: only positions can mask it (go-to-k/cdkd#9447).
    const short = new cdk.CfnParameter(this, 'ShortNoEchoValue', {
      type: 'String',
      noEcho: true,
      // Must match SHORT_TOKEN in verify.sh.
      default: 'q7z',
    });
    short.overrideLogicalId('ShortNoEchoValue');
    new cdk.CfnOutput(this, 'ShortNoEchoExport', {
      value: short.valueAsString,
      exportName: SHORT_NOECHO_EXPORT_NAME,
    }).overrideLogicalId('ShortNoEchoExport');
  }
}
