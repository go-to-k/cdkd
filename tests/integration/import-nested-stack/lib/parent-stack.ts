import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

// covers: AWS::CloudFormation::Stack
class ChildNestedStack extends cdk.NestedStack {
  public readonly param: ssm.StringParameter;

  constructor(scope: Construct, id: string, props?: cdk.NestedStackProps) {
    super(scope, id, props);
    this.param = new ssm.StringParameter(this, 'ChildParam', {
      stringValue: 'child-nested-value',
      description: 'cdkd #464 integ - SSM parameter inside the nested child',
    });
    (this.param.node.defaultChild as cdk.CfnResource).overrideLogicalId('ChildParam');

    // go-to-k/cdkd#9357: named from the child's own AWS::StackName.
    const nameParam = new ssm.StringParameter(this, 'ChildNameParam', {
      stringValue: cdk.Stack.of(this).stackName,
    });
    (nameParam.node.defaultChild as cdk.CfnResource).overrideLogicalId('ChildNameParam');

    const violation = String(this.node.tryGetContext('cdkdImportNestedViolation') ?? '');
    if (violation === 'undeclared' || violation === 'required') {
      const bad = new ssm.CfnParameter(this, 'ChildViolation', { type: 'String', value: 'x' });
      bad.overrideLogicalId('ChildViolation');
      if (violation === 'undeclared') bad.addPropertyOverride('CdkdBogus7592', 'x');
      else bad.addPropertyDeletionOverride('Value');
    }
  }
}

export class ImportNestedStackExample extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const child = new ChildNestedStack(this, 'Child');
    if (child.nestedStackResource) {
      (child.nestedStackResource as cdk.CfnResource).overrideLogicalId('Child');
    }

    const parentParam = new ssm.StringParameter(this, 'ParentParam', {
      stringValue: child.param.parameterName,
      description: 'cdkd #464 integ - parent SSM parameter referencing the child param name',
    });
    (parentParam.node.defaultChild as cdk.CfnResource).overrideLogicalId('ParentParam');
  }
}
