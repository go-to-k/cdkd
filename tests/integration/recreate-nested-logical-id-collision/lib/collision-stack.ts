import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';

function isUpdated(): boolean {
  return (process.env['CDKD_TEST_UPDATE'] ?? '')
    .split(',')
    .map((token) => token.trim())
    .includes('updated');
}

// covers: AWS::CloudFormation::Stack
class CollisionChildStack extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props?: cdk.NestedStackProps) {
    super(scope, id, props);

    // Pins the child's state key to `<parent>~Child` instead of CDK's hashed name.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Child');

    // Parent and child must both declare `SharedTarget`. No autoDeleteObjects: the data guard must
    // be able to refuse deleting the bucket.
    const bucket = new s3.CfnBucket(this, 'SharedTarget', {
      bucketName: `cdkd-recreate-nested-collision-${cdk.Aws.ACCOUNT_ID}`,
      // Must stay an in-place update, so only an inherited recreate flag could delete this bucket.
      ...(isUpdated() ? { tags: [{ key: 'Phase', value: 'two' }] } : {}),
    });
    bucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const childOnly = new ssm.CfnParameter(this, 'ChildOnlyParam', {
      type: 'String',
      name: '/cdkd/recreate-nested-collision/child-only',
      value: 'child-only',
      description: 'cdkd #2567 integ - a resource declared only in the nested child',
    });
    childOnly.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}

export class RecreateNestedCollisionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const role = new iam.Role(this, 'FnRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    const fn = new lambda.CfnFunction(this, 'SharedTarget', {
      functionName: 'cdkd-recreate-nested-collision-fn',
      runtime: 'python3.12',
      handler: 'index.handler',
      role: role.roleArn,
      code: {
        zipFile: [
          'def handler(event, context):',
          '    return {"statusCode": 200, "body": "cdkd 2567 probe"}',
        ].join('\n'),
      },
      description: isUpdated()
        ? 'cdkd #2567 integ - phase two'
        : 'cdkd #2567 integ - phase one',
    });
    fn.addDependency(role.node.defaultChild as cdk.CfnElement);

    new CollisionChildStack(this, 'Child');
  }
}
