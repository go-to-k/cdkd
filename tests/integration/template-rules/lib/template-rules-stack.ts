import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

export const PARAM_PREFIX = '/cdkd/template-rules';

/** covers: AWS::SSM::Parameter, AWS::CloudFormation::Stack */
export class TemplateRulesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps & { deployRegion: string }) {
    super(scope, id, props);
    const mode = process.env.CDKD_TEST_RULE;

    const stage = new cdk.CfnParameter(this, 'Stage', {
      type: 'String',
      default: mode === 'top' ? 'blocked' : 'dev',
    });
    new cdk.CfnParameter(this, 'Size', {
      type: 'Number',
      default: mode === 'constraint' ? 0 : mode === 'not-a-number' ? 'abc' : 5,
      minValue: 1,
    });
    new cdk.CfnRule(this, 'InThisRegion', {
      assertions: [
        {
          assert: cdk.Fn.conditionContains([props.deployRegion], cdk.Aws.REGION),
          assertDescription: `This stack must be deployed to ${props.deployRegion}`,
        },
      ],
    });
    new cdk.CfnRule(this, 'StageGuard', {
      assertions: [
        {
          assert: cdk.Fn.conditionNot(cdk.Fn.conditionEquals(stage.valueAsString, 'blocked')),
          assertDescription: 'Stage must not be blocked',
        },
      ],
    });
    new ssm.StringParameter(this, 'TopParam', {
      parameterName: `${PARAM_PREFIX}/top`,
      stringValue: stage.valueAsString,
    });

    const child = new cdk.NestedStack(this, 'Child', {
      parameters: {
        ChildStage:
          mode === 'nested'
            ? 'blocked'
            : mode === 'nested-constraint'
              ? 'other'
              : mode === 'nested-number' || mode === 'nested-default'
                ? 'changed'
                : 'ok',
        ChildCount: mode === 'nested-number' ? 'abc' : '2',
      },
    });
    // CloudFormation judges a declared Default even when the parent passes a value.
    new cdk.CfnParameter(child, 'ChildCount', {
      type: 'Number',
      default: mode === 'nested-default' ? 'abc' : '1',
    });
    const childStage = new cdk.CfnParameter(child, 'ChildStage', {
      type: 'String',
      allowedValues: ['ok', 'blocked', 'changed'],
    });
    new cdk.CfnRule(child, 'ChildGuard', {
      assertions: [
        {
          assert: cdk.Fn.conditionNot(cdk.Fn.conditionEquals(childStage.valueAsString, 'blocked')),
          assertDescription: 'Child stage must not be blocked',
        },
      ],
    });
    new ssm.StringParameter(child, 'ChildParam', {
      parameterName: `${PARAM_PREFIX}/child`,
      stringValue: childStage.valueAsString,
    });
  }
}
