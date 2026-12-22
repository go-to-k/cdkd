import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

export const CHILD_PARAMETER_NAME = '/cdkd-integ/nested-stack-replace-guard/param';

class ChildNestedStack extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props?: cdk.NestedStackProps) {
    super(scope, id, props);
    // Pin the logical id so the child's state key is `<parent>~Child`.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Child');
    new ssm.StringParameter(this, 'Param', {
      parameterName: CHILD_PARAMETER_NAME,
      stringValue: 'child-value',
    });
  }
}

/**
 * Never set CDKD_TEST_UPDATE=notificationarns on a deploy that is expected to succeed.
 * covers: AWS::CloudFormation::Stack
 * covers: AWS::SSM::Parameter
 */
export class NestedStackReplaceGuardStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const child = new ChildNestedStack(this, 'Child');
    const updates = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    if (updates.includes('notificationarns')) {
      (child.nestedStackResource as cdk.CfnResource).addPropertyOverride('NotificationARNs', [
        this.formatArn({ service: 'sns', resource: 'cdkd-integ-never-created' }),
      ]);
    }
    if (updates.includes('stackname')) {
      (child.nestedStackResource as cdk.CfnResource).addPropertyOverride(
        'StackName',
        'cdkd-integ-renamed-child'
      );
    }
  }
}
