import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/** The SSM parameter names this fixture creates, read back by verify.sh. */
export const PARAM_PREFIX = '/cdkd/template-rules';

/**
 * Issue #7438 fixture: CloudFormation evaluates a template's `Rules` before it
 * touches any resource, and cdkd used to skip the section.
 *
 * - `InThisRegion` asserts `Fn::Contains [[<deploy region>], Ref AWS::Region]`:
 *   it passes only when the pseudo parameter really resolves, so every clean
 *   deploy proves the positive direction.
 * - `CDKD_TEST_RULE=top` defaults the parent's `Stage` parameter to `blocked`,
 *   failing `StageGuard`.
 * - `CDKD_TEST_RULE=nested` passes `blocked` to the nested child's
 *   `ChildStage`, failing the child's `ChildGuard`; the child's parameter value
 *   follows `ChildStage`, so an applied update would be visible.
 * - `CDKD_TEST_RULE=constraint` defaults the parent's `Size` to 0, under its
 *   `MinValue` of 1 (a parameter constraint, the same pre-deploy validation).
 * - `CDKD_TEST_RULE=nested-constraint` passes `other`, outside `ChildStage`'s
 *   `AllowedValues`, to the nested child.
 *
 * covers: AWS::SSM::Parameter, AWS::CloudFormation::Stack
 */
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
      default: mode === 'constraint' ? 0 : 5,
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
        ChildStage: mode === 'nested' ? 'blocked' : mode === 'nested-constraint' ? 'other' : 'ok',
      },
    });
    const childStage = new cdk.CfnParameter(child, 'ChildStage', {
      type: 'String',
      allowedValues: ['ok', 'blocked'],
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
