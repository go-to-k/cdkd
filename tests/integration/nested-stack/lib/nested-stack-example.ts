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

export class NestedStackExample extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const child = new ChildNestedStack(this, 'Child');

    new ssm.StringParameter(this, 'ParentReferenceToChildBucket', {
      stringValue: child.bucket.bucketName,
      description:
        'cdkd nested-stack integ - parent SSM parameter that references the child bucket name (verifies Fn::GetAtt across the nested stack boundary)',
    });
  }
}
