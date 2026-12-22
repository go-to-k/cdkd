import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

// covers: AWS::CloudFormation::Stack
class GrandchildNestedStack extends cdk.NestedStack {
  public readonly param: ssm.StringParameter;

  constructor(scope: Construct, id: string, props?: cdk.NestedStackProps) {
    super(scope, id, props);

    // Pins the `<parent>~<logicalId>` state key; CDK would otherwise auto-generate a hashed
    // logical id.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Grandchild');

    this.param = new ssm.StringParameter(this, 'Param', {
      stringValue:
        process.env['CDKD_INTEG_GRANDCHILD_VALUE'] ?? 'cdkd-nested-stack-deep-grandchild-value',
      description: 'cdkd nested-stack-deep integ - grandchild SSM parameter',
    });
  }
}

class ChildNestedStack extends cdk.NestedStack {
  public readonly param: ssm.StringParameter;

  constructor(scope: Construct, id: string, props?: cdk.NestedStackProps) {
    super(scope, id, props);

    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Child');

    const grandchild = new GrandchildNestedStack(this, 'Grandchild');

    this.param = new ssm.StringParameter(this, 'Param', {
      stringValue: grandchild.param.parameterName,
      description:
        'cdkd nested-stack-deep integ - middle-child SSM parameter that references the grandchild param name via Fn::GetAtt across the bottom boundary',
    });
  }
}

export class NestedStackDeep extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const child = new ChildNestedStack(this, 'Child');

    new ssm.StringParameter(this, 'ParentRef', {
      stringValue: child.param.parameterName,
      description:
        'cdkd nested-stack-deep integ - parent SSM parameter that references the middle-child param name via Fn::GetAtt (transitively pulls through the grandchild)',
    });
  }
}
