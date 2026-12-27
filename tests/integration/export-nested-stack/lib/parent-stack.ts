import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

// covers: AWS::CloudFormation::Stack
class ChildNestedStack extends cdk.NestedStack {
  public readonly param: ssm.StringParameter;

  constructor(scope: Construct, id: string, props?: cdk.NestedStackProps) {
    super(scope, id, props);

    const stageParam = new cdk.CfnParameter(this, 'StageParam', {
      type: 'String',
      description: 'cdkd #464 follow-up - no-Default child Parameter fed by the parent-side Ref',
    });

    // Intentionally unused: fed by the parent's SSM-typed `SsmStage`, so the export must submit
    // the stored value, not the SSM parameter name.
    new cdk.CfnParameter(this, 'SsmStageParam', {
      type: 'String',
      description: 'cdkd #3915 - fed by the parent SSM-typed Parameter',
    });

    // cdkd #9477: fed by per-key Fn::If rows; the export must pass the branch the deploy took.
    new cdk.CfnParameter(this, 'SizeParam', {
      type: 'String',
      description: 'cdkd #9477 - fed by an Fn::If on a parent condition',
    });
    new cdk.CfnParameter(this, 'SsmSizeParam', {
      type: 'String',
      description: 'cdkd #9477 - fed by an Fn::If on a condition over the SSM-typed parent Parameter',
    });

    this.param = new ssm.StringParameter(this, 'ChildParam', {
      stringValue: stageParam.valueAsString,
      description: 'cdkd #464 PR B2 export integ - SSM parameter inside the nested child',
    });
    (this.param.node.defaultChild as cdk.CfnResource).overrideLogicalId('ChildParam');

    // cdkd #9320: the stack's own AWS::StackName, which the export must keep as the CFn name.
    const ownName = new ssm.StringParameter(this, 'OwnStackNameParam', {
      stringValue: cdk.Stack.of(this).stackName,
      description: 'cdkd #9320 - the nested child stack name cdkd resolved',
    });
    (ownName.node.defaultChild as cdk.CfnResource).overrideLogicalId('OwnStackNameParam');

    new cdk.CfnOutput(this, 'ChildParamName', { value: this.param.parameterName });
  }
}

export class ExportNestedStackExample extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const stage = new cdk.CfnParameter(this, 'Stage', {
      type: 'String',
      default: 'prod',
      description: 'cdkd #464 follow-up - parent Parameter fed down to the child via {Ref: Stage}',
    });

    const ssmStage = new cdk.CfnParameter(this, 'SsmStage', {
      type: 'AWS::SSM::Parameter::Value<String>',
      default: process.env['CDKD_TEST_SSM_STAGE_NAME'] ?? '/cdkd-export-nested-stack/stage-3915',
      description: 'cdkd #3915 - SSM-typed parent Parameter passed to the child',
    });

    const isProd = new cdk.CfnCondition(this, 'IsProd9477', {
      expression: cdk.Fn.conditionEquals(stage.valueAsString, 'prod'),
    });
    isProd.overrideLogicalId('IsProd9477');
    // verify.sh's SSM_STAGE_VALUE: the deploy compares the stored value, not the SSM key.
    const ssmStored = new cdk.CfnCondition(this, 'SsmStored9477', {
      expression: cdk.Fn.conditionEquals(ssmStage.valueAsString, 'ssm-resolved-3915'),
    });
    ssmStored.overrideLogicalId('SsmStored9477');

    const child = new ChildNestedStack(this, 'Child', {
      parameters: {
        StageParam: stage.valueAsString,
        SsmStageParam: ssmStage.valueAsString,
        SizeParam: cdk.Fn.conditionIf('IsProd9477', 'large-9477', 'small-9477').toString(),
        SsmSizeParam: cdk.Fn.conditionIf('SsmStored9477', 'ssm-yes-9477', 'ssm-no-9477').toString(),
      },
    });
    if (child.nestedStackResource) {
      (child.nestedStackResource as cdk.CfnResource).overrideLogicalId('Child');
      (child.nestedStackResource as cdk.CfnResource).addPropertyOverride('Tags', [
        { Key: 'cdkd-integ-row-tag', Value: 'child-6887' },
      ]);
    }

    const parentParam = new ssm.StringParameter(this, 'ParentParam', {
      stringValue: 'parent-value',
      description: 'cdkd #464 PR B2 export integ - parent SSM parameter',
    });
    (parentParam.node.defaultChild as cdk.CfnResource).overrideLogicalId('ParentParam');
  }
}
