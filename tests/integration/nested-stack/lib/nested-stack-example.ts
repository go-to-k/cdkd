import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ssm from 'aws-cdk-lib/aws-ssm';

// covers: AWS::CloudFormation::Stack
class ChildNestedStack extends cdk.NestedStack {
  public readonly bucket: s3.Bucket;

  constructor(scope: Construct, id: string, props?: cdk.NestedStackProps) {
    super(scope, id, props);

    // Pins the child's state key to `<parent>~Child` instead of the long CDK-generated id.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Child');

    // Never add `autoDeleteObjects`: verify.sh Phase B needs this child bucket's delete to fail
    // while it holds an object.
    this.bucket = new s3.Bucket(this, 'Bucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new iam.Role(this, 'Role', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'cdkd nested-stack integ - IAM role under the child',
    });

    new ssm.StringParameter(this, 'Param', {
      stringValue: 'child-nested-value',
      description: 'cdkd nested-stack integ - SSM parameter under the child',
    });
  }
}

// A child whose whole `Parameters` block is an `Fn::If` (go-to-k/cdkd#9474).
class ConditionalParametersChild extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props?: cdk.NestedStackProps) {
    super(scope, id, props);
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('CondChild');
    const p = new cdk.CfnParameter(this, 'P', { type: 'String', default: 'dflt-9474' });
    const q = new cdk.CfnParameter(this, 'Q', { type: 'String', default: 'q-default-9474' });
    new ssm.StringParameter(this, 'FromP', {
      stringValue: p.valueAsString,
      description: 'cdkd nested-stack integ - reads P from a whole-block Fn::If (issue #9474)',
    });
    new ssm.StringParameter(this, 'FromQ', {
      stringValue: q.valueAsString,
      description: 'cdkd nested-stack integ - reads Q, a NoEcho value in the taken branch (issue #9474)',
    });
  }
}

// Gets its parent's Number parameter, given `1.50`; CloudFormation hands that text (go-to-k/cdkd#9385).
class NumberParameterChild extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props?: cdk.NestedStackProps) {
    super(scope, id, props);
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('NumChild');
    const n = new cdk.CfnParameter(this, 'N', { type: 'String' });
    const given = new cdk.CfnCondition(this, 'Given9385', {
      expression: cdk.Fn.conditionEquals(n.valueAsString, '1.50'),
    });
    const param = new ssm.StringParameter(this, 'Given9385Param', {
      stringValue: 'given-9385',
      description: 'cdkd nested-stack integ - created only if the child got 1.50 (issue #9385)',
    });
    const cfn = param.node.defaultChild as ssm.CfnParameter;
    cfn.overrideLogicalId('Given9385');
    cfn.cfnOptions.condition = given;
  }
}

export class NestedStackExample extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const child = new ChildNestedStack(this, 'Child');

    // `-c stage9474=dev` takes the AWS::NoValue branch, so the child gets its Defaults.
    const stage = new cdk.CfnParameter(this, 'Stage9474', {
      type: 'String',
      default: (this.node.tryGetContext('stage9474') as string | undefined) ?? 'prod',
    });
    const pw = new cdk.CfnParameter(this, 'Pw9474', {
      type: 'String',
      noEcho: true,
      default: 'pw-secret-9474-x7',
    });
    const useA = new cdk.CfnCondition(this, 'UseA9474', {
      expression: cdk.Fn.conditionEquals(stage.valueAsString, 'prod'),
    });
    const cond = new ConditionalParametersChild(this, 'CondChild');
    (cond.nestedStackResource as cdk.CfnResource).addPropertyOverride(
      'Parameters',
      cdk.Fn.conditionIf(
        useA.logicalId,
        { P: 'a-9474', Q: pw.valueAsString },
        cdk.Aws.NO_VALUE
      )
    );

    const n9385 = new cdk.CfnParameter(this, 'N9385', { type: 'Number', default: '1.50' });
    new NumberParameterChild(this, 'NumChild', { parameters: { N: n9385.valueAsString } });

    new ssm.StringParameter(this, 'ParentReferenceToChildBucket', {
      stringValue: child.bucket.bucketName,
      description:
        'cdkd nested-stack integ - parent SSM parameter that references the child bucket name (verifies Fn::GetAtt across the nested stack boundary)',
    });
  }
}
