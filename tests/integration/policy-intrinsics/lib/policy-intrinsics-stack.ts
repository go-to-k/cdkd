import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

// covers: AWS::SSM::Parameter
class ChildStack extends cdk.NestedStack {}

/** CloudFormation settles these without a transform; the kept ones outlive the destroy. */
export class PolicyIntrinsicsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const updated = process.env.CDKD_TEST_UPDATE === 'true';
    this.addParameters(this, 'root', updated);
    new cdk.CfnParameter(this, 'Stage', { type: 'String', default: 'prod' });

    const child = new ChildStack(this, 'Child', { parameters: { Stage: 'prod' } });
    new cdk.CfnParameter(child, 'Stage', { type: 'String', default: 'dev' });
    this.addParameters(child, 'child', false);
  }

  private addParameters(stack: cdk.Stack, prefix: string, updated: boolean): void {
    new cdk.CfnCondition(stack, 'IsProd', {
      expression: cdk.Fn.conditionEquals(cdk.Fn.ref('Stage'), 'prod'),
    });
    new cdk.CfnParameter(stack, 'Policy', { type: 'String', default: 'Retain' });
    new cdk.CfnMapping(stack, 'Policies', {
      mapping: { prod: { drop: 'Delete' }, dev: { drop: 'Retain' } },
    });
    const parameter = (name: string, policies: Record<string, unknown>): void => {
      const p = new ssm.CfnParameter(stack, name, {
        type: 'String',
        name: `/${this.stackName}/${prefix}/${name}${updated && name === 'Replaced' ? '-v2' : ''}`,
        value: 'v',
      });
      for (const [key, value] of Object.entries(policies)) p.addOverride(key, value);
    };
    parameter('KeptIf', { DeletionPolicy: { 'Fn::If': ['IsProd', 'Retain', 'Delete'] } });
    parameter('KeptRef', { DeletionPolicy: { Ref: 'Policy' } });
    parameter('Dropped', {
      DeletionPolicy: { 'Fn::FindInMap': ['Policies', { Ref: 'Stage' }, 'drop'] },
    });
    parameter('Replaced', {
      UpdateReplacePolicy: { 'Fn::If': ['IsProd', 'Retain', 'Delete'] },
    });
  }
}
