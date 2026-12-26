import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

/**
 * covers: AWS::CloudFormation::Stack
 * covers: AWS::SSM::Parameter
 */
const STAGE_VALUE_4479 = 'cdkd-4479-stage-live';

class SecretChild extends cdk.NestedStack {
  constructor(
    scope: Construct,
    id: string,
    names: { parameterName: string; apiReference: string },
    props: cdk.NestedStackProps
  ) {
    super(scope, id, props);
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Child');

    const password = new cdk.CfnParameter(this, 'DbPassword', { type: 'String' });
    password.overrideLogicalId('DbPassword');

    const stage = new cdk.CfnParameter(this, 'Stage', { type: 'String' });
    stage.overrideLogicalId('Stage');
    const edit = process.env['CDKD_4479_EDIT'];
    const isLive = new cdk.CfnCondition(this, 'IsLive4479', {
      expression: cdk.Fn.conditionEquals(
        stage.valueAsString,
        edit === 'literal' ? 'cdkd-4479-stage-production' : STAGE_VALUE_4479
      ),
    });
    isLive.overrideLogicalId('IsLive4479');
    const [whenLive, whenOther] =
      edit === 'swap'
        ? ['scrub-nested-child other', 'scrub-nested-child live']
        : ['scrub-nested-child live', 'scrub-nested-child other'];

    const param = new ssm.StringParameter(this, 'PwParam', {
      parameterName: names.parameterName,
      stringValue: password.valueAsString,
      description: cdk.Fn.conditionIf(isLive.logicalId, whenLive, whenOther).toString(),
    });
    (param.node.defaultChild as ssm.CfnParameter).overrideLogicalId('PwParam');

    const output = new cdk.CfnOutput(this, 'PwOut', { value: password.valueAsString });
    output.overrideLogicalId('PwOut');

    const apiOutput = new cdk.CfnOutput(this, 'ApiOut', { value: names.apiReference });
    apiOutput.overrideLogicalId('ApiOut');

    const sizeOutput = new cdk.CfnOutput(this, 'Size4479', {
      value: cdk.Fn.conditionIf(isLive.logicalId, 'big-4479', 'small-4479').toString(),
    });
    sizeOutput.overrideLogicalId('Size4479');

    // Every part but the token is a pseudo parameter, the shape a partial mask would keep in clear.
    const pseudoToken = new cdk.CfnParameter(this, 'PseudoToken', { type: 'String', noEcho: true });
    pseudoToken.overrideLogicalId('PseudoToken');
    const pseudoOutput = new cdk.CfnOutput(this, 'PseudoOut', {
      value: cdk.Fn.sub('${AWS::AccountId}:${AWS::StackName}:${PseudoToken}'),
    });
    pseudoOutput.overrideLogicalId('PseudoOut');
    const nameOutput = new cdk.CfnOutput(this, 'ChildName', { value: cdk.Aws.STACK_NAME });
    nameOutput.overrideLogicalId('ChildName');
  }
}

export class ScrubNestedChildStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const account = cdk.Stack.of(this).account;
    const secretName = `cdkd-scrub-nested-child-${account}`;
    new SecretChild(
      this,
      'Child',
      {
        parameterName: `cdkd-scrub-nested-child-pw-${account}`,
        apiReference: `{{resolve:secretsmanager:${secretName}:SecretString:api::}}`,
      },
      {
        parameters: {
          DbPassword: `{{resolve:secretsmanager:${secretName}:SecretString:password::}}`,
          Stage: `{{resolve:secretsmanager:${secretName}:SecretString:stage::}}`,
          PseudoToken: process.env['CDKD_PSEUDO_TOKEN'] ?? 'cdkd-scrub-pseudo-unset',
        },
      }
    );
  }
}
